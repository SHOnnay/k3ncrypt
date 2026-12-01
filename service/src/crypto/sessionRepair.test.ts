import { sessionRepairRollout, REPAIR_MAX_PER_HOUR, REPAIR_WINDOW_MS, afterRepair, decideRepair, emptyRepairState, encodeRepairState, isPreKeyWire, mayHonourRequest, onUndecryptable, parseRepairState } from './sessionRepair';

const checked = { verification: 'verified', changeStatus: 'unchanged', identityId: 'fp-a' };
const t0 = 1_800_000_000_000;

describe('K3-307 session repair rules', () => {
    it('opens a window and sends one request; a second failure inside the window sends nothing more', () => {
        const first = onUndecryptable(emptyRepairState(), checked, t0);
        expect(first.send).toBe(true);
        expect(onUndecryptable(first.next, checked, t0 + 1000).send).toBe(false);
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

it('this release honours no request and sends none (both switch on together next release)', () => {
    expect(sessionRepairRollout).toEqual({ sendRequests: false, honourRequests: false });
});
