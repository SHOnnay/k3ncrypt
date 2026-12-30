import { afterAnswer, afterHonour, beginRepairRequest, renewedJustNow, withoutPendingRequest, sessionRepairRollout, REPAIR_MAX_PER_HOUR, REPAIR_WINDOW_MS, afterRepair, decideRepair, emptyRepairState, encodeRepairState, isPreKeyWire, mayHonourRequest, onUndecryptable, parseRepairState } from './sessionRepair';

const checked = { verification: 'verified', changeStatus: 'unchanged', identityId: 'fp-a' };
const t0 = 1_800_000_000_000;

describe('K3-307 session repair rules', () => {
    it('opens a window and sends one request; a second failure inside the window sends nothing more', () => {
        const first = onUndecryptable(emptyRepairState(), checked, t0);
        expect(first.send).toBe(true);
        expect(onUndecryptable(beginRepairRequest(first.next, checked, t0)!, checked, t0 + 1000).send).toBe(false); // the 5-minute pause
        expect(decideRepair(first.next, checked, 'fp-a', t0 + REPAIR_WINDOW_MS)).toBe('accept');
        expect(decideRepair(first.next, checked, 'fp-a', t0 + REPAIR_WINDOW_MS + 1)).toBe('no-window');
    });

    it('only a checked, unchanged contact with the same key is repaired automatically', () => {
        const open = onUndecryptable(emptyRepairState(), checked, t0).next;
        expect(decideRepair(open, checked, 'fp-other', t0 + 1)).toBe('different-key');
        expect(decideRepair(open, { ...checked, verification: 'unverified' }, 'fp-a', t0 + 1)).toBe('not-eligible');
        expect(decideRepair(open, { ...checked, changeStatus: 'changed' }, 'fp-a', t0 + 1)).toBe('not-eligible');
        expect(onUndecryptable(emptyRepairState(), { ...checked, verification: 'unverified' }, t0).send).toBe(false);
    });

    it('enforces at most 3 repairs per contact per hour, on both sides', () => {
        let state = emptyRepairState();
        for (let i = 0; i < REPAIR_MAX_PER_HOUR; i += 1) {
            const at = t0 + i * 60_000;
            state = onUndecryptable(state, checked, at).next;
            expect(decideRepair(state, checked, 'fp-a', at + 1)).toBe('accept');
            state = afterRepair(state, at + 1);
        }
        const fourth = onUndecryptable(state, checked, t0 + 10 * 60_000);
        expect(fourth.send).toBe(false);
        expect(decideRepair(fourth.next, checked, 'fp-a', t0 + 10 * 60_000 + 1)).toBe('rate-limited');
        expect(mayHonourRequest(state, checked, t0 + 10 * 60_000)).toBe(false);
        expect(mayHonourRequest(state, checked, t0 + 61 * 60_000 + 2)).toBe(true);
    });

    it('round-trips its record and tolerates damage; recognises pre-key wire messages', () => {
        const state = afterRepair(onUndecryptable(emptyRepairState(), checked, t0).next, t0 + 5);
        expect(parseRepairState(encodeRepairState(state))).toEqual(state);
        expect(parseRepairState(new TextEncoder().encode('nope').buffer as ArrayBuffer)).toEqual(emptyRepairState());
        expect(isPreKeyWire(JSON.stringify({ version: 1, message_type: 0, ciphertext: 'x' }))).toBe(true);
        expect(isPreKeyWire(JSON.stringify({ version: 1, message_type: 1, ciphertext: 'x' }))).toBe(false);
    });
});

it('release N+1 honours and sends signed requests; one switch turns all sending off', () => {
    expect(sessionRepairRollout).toEqual({ sendRequests: true, honourRequests: true });
});

describe('K3-308 N+1 requester rules (ADR 0010, Amendment B (a))', () => {
    const DAY = 24 * 60 * 60_000;
    const wanted = () => onUndecryptable(emptyRepairState(), checked, t0).next;

    it('a wanted request is counted and armed for 7 days only when it is sent, even days later', () => {
        expect(wanted()).toMatchObject({ pendingSince: t0, requests: [] });
        const sent = beginRepairRequest(wanted(), checked, t0 + 3 * DAY)!;
        expect(sent).toMatchObject({ requests: [t0 + 3 * DAY], armedUntil: t0 + 10 * DAY, troubleSince: t0 + 3 * DAY, pendingSince: t0 });
        expect(withoutPendingRequest(sent)).not.toHaveProperty('pendingSince');
        expect(beginRepairRequest(withoutPendingRequest(sent), checked, t0 + 3 * DAY)).toBeUndefined();
        expect(beginRepairRequest(wanted(), checked, t0 + 7 * DAY + 1)).toBeUndefined();
        expect(beginRepairRequest(wanted(), { ...checked, verification: 'unverified' }, t0)).toBeUndefined();
    });

    it('the arm accepts the pinned key of a checked contact until the 7 days end; an answer leaves 5 minutes, an old message leaves it alone', () => {
        const armed = beginRepairRequest(wanted(), checked, t0)!;
        expect(decideRepair(armed, checked, 'fp-a', t0 + 7 * DAY - 1)).toBe('accept');
        expect(decideRepair(armed, checked, 'fp-a', t0 + 7 * DAY)).toBe('no-window');
        expect(decideRepair(armed, checked, 'fp-a', t0 - 1)).toBe('accept'); // clock set back: counts as set now, as on Android
        expect(decideRepair(armed, checked, 'fp-other', t0 + DAY)).toBe('different-key');
        expect(decideRepair(armed, { ...checked, verification: 'unverified' }, 'fp-a', t0 + DAY)).toBe('not-eligible');
        expect(decideRepair(afterRepair(armed, t0 + DAY), checked, 'fp-a', t0 + 2 * DAY)).toBe('accept');
        const answered = afterAnswer(afterRepair(armed, t0 + DAY), t0 + DAY);
        expect(decideRepair(answered, checked, 'fp-a', t0 + DAY + REPAIR_WINDOW_MS - 1)).toBe('accept');
        expect(decideRepair(answered, checked, 'fp-a', t0 + DAY + REPAIR_WINDOW_MS)).toBe('no-window');
        expect(afterAnswer(answered, t0 + DAY + 60_000).armedUntil).toBe(answered.armedUntil); // never longer
    });

    it('sends at most 3 requests an hour', () => {
        let state = wanted();
        for (let i = 0; i < REPAIR_MAX_PER_HOUR; i += 1) state = beginRepairRequest(state, checked, t0 + i * 6 * 60_000)!;
        expect(beginRepairRequest(state, checked, t0 + 18 * 60_000)).toBeUndefined();
        expect(beginRepairRequest(state, checked, t0 + 60 * 60_000 + 2)).toBeDefined();
    });

    it('honouring the contact leaves this device own arm 5 minutes (both sides asked at once)', () => {
        const honoured = afterHonour(beginRepairRequest(wanted(), checked, t0)!, t0 + 1);
        expect(honoured.repairs).toEqual([t0 + 1]);
        expect(decideRepair(honoured, checked, 'fp-a', t0 + REPAIR_WINDOW_MS)).toBe('accept');
        expect(decideRepair(honoured, checked, 'fp-a', t0 + DAY)).toBe('no-window');
        expect(renewedJustNow(honoured, t0 + 2)).toBe(true);
        expect(renewedJustNow(honoured, t0 + 2 + REPAIR_WINDOW_MS)).toBe(false);
    });

    it('round-trips the new fields', () => {
        const state = beginRepairRequest(wanted(), checked, t0)!;
        expect(parseRepairState(encodeRepairState(state))).toEqual(state);
    });
});
