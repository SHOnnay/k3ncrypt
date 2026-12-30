import { fromBase64Url, toBase64Url } from './base64url';

/**
 * K3-307 automatic session repair: the owner-approved limits, as pure rules.
 *
 * - A repair is requested only after an undecryptable message from a contact that is checked and unchanged.
 * - A fresh pre-key session from that contact is accepted automatically only while a repair window is open
 *   (at most 5 minutes after that undecryptable message) or while this device waits for the answer to a request it sent
 *   (K3-308, ADR 0010 Amendment B (a); K3-304: until 5 minutes after the answer, at most 7 days), only when it is signed
 *   by the SAME identity key that was checked (unchanged), and at most 3 times per contact per hour. Anything else goes to
 *   the identity-change check. Over the hourly limit the new session is only kept for reading (`sessionPlaces`).
 * - K3-304: a session start refused only for want of such a permission asks too. All of it ends 7 days after the first
 *   request that was handed over; a failure, or a state stored by an older version, never starts those 7 days.
 * - K3-304: a request that was handed over is repeated only after something fails more than 5 minutes after it, or after 24 hours.
 *   Without a sure yes it may be repeated after 5 minutes, after a clear no when the contact next joins.
 * - The request is content-free; nothing about the message is sent.
 */
export const SESSION_REPAIR_RECORD = 'conversation-session-repair';
export const REPAIR_WINDOW_MS = 5 * 60_000;
export const REPAIR_MAX_PER_HOUR = 3;
/** A request that was handed over is repeated after a new failure, or else once a day: beta.55 drops its session for every one. */
export const REPAIR_REPEAT_MS = 24 * 60 * 60_000;
/** Amendment B (a): how long a sent request keeps waiting for the contact's fresh session. */
export const REPAIR_ANSWER_WAIT_MS = 7 * 24 * 60 * 60_000;
/** ADR 0010 re-send set: the newest undelivered messages of the chat, at most this many and this old. */
export const RESEND_MAX_MESSAGES = 50;
export const RESEND_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export const SESSION_RENEWED_NOTE = 'Secure session renewed';

/**
 * K3-308 (ADR 0010 rule 4, "Honouring"): a used repair-request nonce (id = nonce, value = expiresAt), pruned on
 * connect once `now > expiresAt + 5 min`, and the per-room archive of sessions retired by an honoured request: kept
 * for inbound only (messages the contact sent before it saw the request), newest 2, at most 7 days.
 */
export const SESSION_REPAIR_REPLAY_RECORD = 'session-repair-replay-v1';
export const SESSION_ARCHIVE_RECORD = 'vodozemac-session-archive-v1';
export const REPAIR_NONCE_GRACE_MS = 5 * 60_000;
export const SESSION_ARCHIVE_KEEP = 2;
export const SESSION_ARCHIVE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/**
 * `archivedAt`: first kept at. `aside`: it was never the current session. `mayReturn`: the contact may write on it now
 * although a newer one replaced it here. An older version ignores the last two.
 */
export interface ArchivedSession { readonly archivedAt: number; readonly session: string; readonly aside?: true; readonly mayReturn?: true }

/** The stored archive entries, newest first; corrupt input reads as empty. */
export const readSessionArchive = (existing: ArrayBuffer | undefined): ArchivedSession[] => {
    try {
        const parsed: unknown = existing ? JSON.parse(new TextDecoder().decode(existing)) : [];
        return Array.isArray(parsed) ? parsed.filter((item): item is ArchivedSession =>
            Boolean(item) && Number.isSafeInteger(item.archivedAt) && typeof item.session === 'string') : [];
    } catch { return []; }
};

/**
 * K3-308 release N+1 (ADR 0010). `honourRequests`: only a signed request (checked contact, pinned key, nonce, hourly
 * limit) is honoured; an unsigned one is always ignored, and the old session is kept for inbound. While it is on, join
 * and subscribe advertise `session-repair-auth-v1`.
 *
 * `sendRequests` is the single off switch for everything N+1 writes: signed repair requests, the content-free
 * session-start message and the re-send set. With it off this build behaves as release N (honours, writes nothing new).
 */
export const sessionRepairRollout = { sendRequests: true, honourRequests: true };
const HOUR_MS = 60 * 60_000;

export interface SessionRepairState {
    readonly version: 1;
    /** When the last undecryptable message from this contact opened the window (ms since epoch). */
    readonly windowOpenedAt?: number;
    /** Times repair requests were sent (last hour kept). */
    readonly requests: readonly number[];
    /** Times a repaired session was accepted (last hour kept). */
    readonly repairs: readonly number[];
    /** A request was sent: a fresh session from the pinned key is accepted until then. An answer moves it to 5 minutes at most. */
    readonly armedUntil?: number;
    /** A fresh session is wanted since then and nobody answered yet. */
    readonly pendingSince?: number;
    /** K3-304: the first request of this trouble that was handed over to the contact, or may have been. */
    readonly troubleSince?: number;
    /** Since the last failure of this trouble a message of the contact opened on the current session. */
    readonly opened?: true;
    /** The last request, while nothing failed later than 5 minutes after it; `handedOver` once the relay said that the contact got it. */
    readonly lastAsked?: { readonly at: number; readonly handedOver?: true };
    /** How the current session came to be; only after a repair. */
    readonly origin?: SessionOrigin;
}

/**
 * `answeredAt`: the current session was made by an answer, ours or the contact's, at this time (0: it is one that came back).
 * `keptSince`: it was a kept session before, first since this time. `askedAt`: when the contact last asked; a session kept
 * before that never comes back.
 */
export interface SessionOrigin { readonly answeredAt?: number; readonly keptSince?: number; readonly askedAt?: number }

export interface RepairContact {
    readonly verification: string;
    readonly changeStatus: string;
    readonly identityId?: string;
}

export const emptyRepairState = (): SessionRepairState => ({ version: 1, requests: [], repairs: [] });

/** A time from the future (a clock that was ahead) counts as now, so a changed clock never empties the hourly count. */
const recent = (times: readonly number[], now: number): number[] => times.map((t) => Math.min(t, now)).filter((t) => now - t < HOUR_MS);

export const parseRepairState = (bytes: ArrayBuffer | undefined): SessionRepairState => {
    if (!bytes) return emptyRepairState();
    try {
        const value = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
        if (value?.version !== 1 || !Array.isArray(value.requests) || !Array.isArray(value.repairs)) return emptyRepairState();
        const nums = (list: unknown[]): number[] => list.filter((t): t is number => typeof t === 'number' && Number.isFinite(t)).slice(-16);
        const times = (from: Record<string, unknown>, ...names: string[]): Record<string, number> => Object.fromEntries(names.flatMap((name) =>
            typeof from[name] === 'number' && Number.isFinite(from[name]) ? [[name, from[name] as number]] : []));
        const origin = value.origin && typeof value.origin === 'object' ? times(value.origin as Record<string, unknown>, 'answeredAt', 'keptSince', 'askedAt') : undefined;
        const asked = value.lastAsked && typeof value.lastAsked === 'object' ? value.lastAsked as Record<string, unknown> : undefined;
        return { version: 1, requests: nums(value.requests), repairs: nums(value.repairs),
            ...times(value, 'windowOpenedAt', 'armedUntil', 'pendingSince', 'troubleSince'),
            ...(typeof asked?.at === 'number' && Number.isFinite(asked.at) ? { lastAsked: { at: asked.at, ...(asked.handedOver === true ? { handedOver: true as const } : {}) } } : {}),
            ...(value.opened === true ? { opened: true as const } : {}), ...(origin && Object.keys(origin).length > 0 ? { origin } : {}) };
    } catch { return emptyRepairState(); }
};

export const encodeRepairState = (state: SessionRepairState): ArrayBuffer => new TextEncoder().encode(JSON.stringify(state)).buffer as ArrayBuffer;

/** Only a checked, unchanged contact can take part in automatic repair. */
export const repairEligible = (contact: RepairContact | undefined): contact is RepairContact =>
    Boolean(contact && contact.verification === 'verified' && contact.changeStatus === 'unchanged' && contact.identityId);

/** Every stored time of the future becomes now, so that it does not stay "now" until the clock gets there. The same object: nothing to change. */
export const settledState = (state: SessionRepairState, now: number): SessionRepairState => {
    const past = (time: number | undefined) => time !== undefined && time > now;
    if (![state.windowOpenedAt, state.pendingSince, state.troubleSince, state.lastAsked?.at, ...state.requests, ...state.repairs].some(past) &&
        !(state.armedUntil !== undefined && state.armedUntil > now + REPAIR_ANSWER_WAIT_MS)) return state;
    const least = (name: 'windowOpenedAt' | 'pendingSince' | 'troubleSince') => state[name] === undefined ? {} : { [name]: Math.min(state[name]!, now) };
    return { ...state, requests: state.requests.map((t) => Math.min(t, now)), repairs: state.repairs.map((t) => Math.min(t, now)),
        ...least('windowOpenedAt'), ...least('pendingSince'), ...least('troubleSince'),
        ...(state.lastAsked === undefined ? {} : { lastAsked: { ...state.lastAsked, at: Math.min(state.lastAsked.at, now) } }),
        ...(state.armedUntil === undefined ? {} : { armedUntil: Math.min(state.armedUntil, now + REPAIR_ANSWER_WAIT_MS) }) };
};

/** The last moment of this trouble: no request and no permission goes beyond it. */
const troubleEnds = (state: SessionRepairState, now: number): number => Math.min(state.troubleSince ?? now, now) + REPAIR_ANSWER_WAIT_MS;
const over = (state: SessionRepairState, now: number): boolean => state.troubleSince !== undefined && troubleEnds(state, now) <= now;
/** Seven days after the contact was asked, without an answer or a message that opened since: this device stops trying by itself. */
export const gaveUp = (state: SessionRepairState, now: number): boolean => over(state, now) && !state.opened;

/**
 * The state without a trouble that ended quietly after its 7 days: the contact could never be asked, or the chat worked
 * again without an answer. The next failure is new trouble.
 */
export const currentTrouble = (state: SessionRepairState, now: number): SessionRepairState => {
    if (over(state, now)) return state.opened ? { ...state, pendingSince: undefined, troubleSince: undefined, opened: undefined } : state;
    return state.troubleSince === undefined && state.pendingSince !== undefined && now - state.pendingSince >= REPAIR_ANSWER_WAIT_MS ? { ...state, pendingSince: undefined } : state;
};

const within = (time: number | undefined, now: number): boolean => time !== undefined && now - Math.min(time, now) <= REPAIR_WINDOW_MS;

/** The last request after a failure: what fails within 5 minutes of it was on its way, or is the same message again, and says nothing new. */
const sinceAsked = ({ lastAsked }: SessionRepairState, now: number): SessionRepairState['lastAsked'] => within(lastAsked?.at, now) ? lastAsked : undefined;

/** A failure after a session was adopted and the 7 days are over is new trouble; while one is still wanted it never is. */
const wantedNow = (stored: SessionRepairState, now: number): SessionRepairState => {
    const state: SessionRepairState = { ...currentTrouble(stored, now), opened: undefined, lastAsked: sinceAsked(stored, now) };
    return state.pendingSince !== undefined ? state : { ...state, pendingSince: now, ...(gaveUp(state, now) ? { troubleSince: undefined } : {}) };
};

/**
 * After an undecryptable message: open the window, and say whether a request may go out now. The request itself is counted
 * when it is sent (`beginRepairRequest`), which may be later: the contact can be offline. Right after a repair, what still
 * fails is old ciphertext that was on its way; it is not a reason to ask again.
 */
export const onUndecryptable = (state: SessionRepairState, contact: RepairContact | undefined, now: number): { next: SessionRepairState; send: boolean } => {
    if (!repairEligible(contact)) return { next: state, send: false };
    const next: SessionRepairState = { ...(renewedJustNow(state, now) ? state : wantedNow(state, now)), requests: recent(state.requests, now), repairs: recent(state.repairs, now),
        windowOpenedAt: within(state.windowOpenedAt, now) ? Math.min(state.windowOpenedAt!, now) : now };
    return { next, send: repairWanted(next, now) && mayAsk(next, now) };
};

/** K3-304: a session start was refused only because nothing allowed it. Asks for a fresh session; opens no window. */
export const afterRefusal = (state: SessionRepairState, now: number): SessionRepairState => wantedNow(state, now);

/** True while a fresh session is wanted and this device has not given up. */
export const repairWanted = (state: SessionRepairState, now: number): boolean => currentTrouble(state, now).pendingSince !== undefined && !gaveUp(state, now);

/** The relay handed the last request over and nothing new failed since: its answer may still come. */
const waitsForAnswer = ({ lastAsked }: SessionRepairState, now: number): boolean =>
    lastAsked?.handedOver === true && now - Math.min(lastAsked.at, now) < REPAIR_REPEAT_MS;

/** The relay handed the request over. A failure since then, or a newer request, keeps its place. */
export const afterHandedOver = (state: SessionRepairState, askedAt: number): SessionRepairState =>
    state.lastAsked?.at === askedAt ? { ...state, lastAsked: { at: askedAt, handedOver: true } } : state;

/**
 * The contact got the last request but still writes on a session this device replaced, or on one it cannot open: the request
 * did not bring both to one session, and the next needs only the 5-minute pause. The same object: nothing to change.
 */
export const afterOtherSession = (state: SessionRepairState, now: number): SessionRepairState => sinceAsked(state, now) === state.lastAsked ? state : { ...state, lastAsked: undefined };

/** `lastRefused`: the relay clearly did not hand the last request over, so only the hourly limit applies, not the 5-minute pause. */
export const mayAsk = (state: SessionRepairState, now: number, lastRefused = false): boolean => {
    const requests = recent(state.requests, now);
    return !waitsForAnswer(state, now) && requests.length < REPAIR_MAX_PER_HOUR && recent(state.repairs, now).length < REPAIR_MAX_PER_HOUR &&
        (lastRefused || !requests.some((at) => within(at, now)));
};

/**
 * The state to store before a request goes out (counted, and armed for the answer), or undefined when none may be sent. The
 * start of the 7 days is stored here too; `withdrawRequest` takes it back.
 */
export const beginRepairRequest = (stored: SessionRepairState, contact: RepairContact | undefined, now: number, lastRefused = false): SessionRepairState | undefined => {
    if (!repairEligible(contact) || !repairWanted(stored, now) || !mayAsk(stored, now, lastRefused)) return undefined;
    const state = currentTrouble(stored, now);
    const next = { ...state, requests: [...recent(state.requests, now), now], repairs: recent(state.repairs, now), troubleSince: state.troubleSince ?? now, lastAsked: { at: now } };
    return { ...next, armedUntil: troubleEnds(next, now) };
};

/** What one request stored: its time, the arm it set and the one before. */
export interface StoredRequest { readonly askedAt: number; readonly armedUntil: number; readonly armedBefore?: number }

/** The request clearly did not reach the contact: the start and the arm that only this request set are taken back. An arm that changed since stays. */
export const withdrawRequest = (state: SessionRepairState, request: StoredRequest, now: number): SessionRepairState => ({ ...state,
    ...(state.lastAsked?.at === request.askedAt ? { lastAsked: undefined } : {}),
    ...(state.troubleSince === request.askedAt ? { troubleSince: undefined, opened: undefined } : {}),
    ...(state.armedUntil !== request.armedUntil ? {}
        : { armedUntil: request.armedBefore !== undefined && request.armedBefore > now ? Math.min(request.armedBefore, request.armedUntil) : undefined }) });

/** Nothing is wanted any more (sending is switched off). */
export const withoutPendingRequest = ({ pendingSince: _sent, ...state }: SessionRepairState): SessionRepairState => state;

export type RepairDecision = 'accept' | 'no-window' | 'not-eligible' | 'different-key' | 'rate-limited';

/** May a fresh pre-key session from this sender replace the current one? Over the limit ('rate-limited') it is only kept for reading. */
export const decideRepair = (state: SessionRepairState, contact: RepairContact | undefined, senderFingerprint: string, now: number): RepairDecision => {
    if (!repairEligible(contact)) return 'not-eligible';
    if (contact.identityId !== senderFingerprint) return 'different-key';
    const windowOpen = within(state.windowOpenedAt, now) && !over(state, now);
    if (!windowOpen && !(state.armedUntil !== undefined && now < state.armedUntil)) return 'no-window';
    return mayRepair(state, now) ? 'accept' : 'rate-limited';
};

export const mayRepair = (state: SessionRepairState, now: number): boolean => recent(state.repairs, now).length < REPAIR_MAX_PER_HOUR;

/** After an accepted repair: the window closes and the repair counts toward the hourly limit. Only an answer ends the trouble (`afterAnswer`). */
export const afterRepair = (state: SessionRepairState, now: number): SessionRepairState =>
    ({ ...state, requests: recent(state.requests, now), repairs: [...recent(state.repairs, now), now], windowOpenedAt: undefined, pendingSince: undefined, lastAsked: undefined });

/**
 * The contact answered, or this device answered the contact: nothing is wanted any more. The arm ends 5 minutes from now
 * at the latest, and is only ever moved nearer, so a second answer never starts the time again.
 */
export const afterAnswer = (state: SessionRepairState, now: number): SessionRepairState => ({ ...state, windowOpenedAt: undefined, pendingSince: undefined, troubleSince: undefined,
    opened: undefined, lastAsked: undefined, armedUntil: state.armedUntil !== undefined && state.armedUntil > now ? Math.min(state.armedUntil, now + REPAIR_WINDOW_MS) : undefined });

/** After honouring the contact's request: it counts toward the hourly limit, and both have a new session, so the own trouble is over too. */
export const afterHonour = (state: SessionRepairState, now: number): SessionRepairState => afterAnswer(afterRepair(state, now), now);

/**
 * A message of the contact opened on the current session, so the contact still writes on it. A chat that gave up ends that
 * state; before the 7 days are over it is only noted. Never sets or moves an arm. The same object: nothing to change.
 */
export const afterOpened = (state: SessionRepairState, now: number): SessionRepairState => {
    if (state.troubleSince === undefined || state.opened) return state;
    return gaveUp(state, now) ? { ...state, pendingSince: undefined, troubleSince: undefined } : { ...state, opened: true };
};

/** The person checked the contact again: what is still wanted gets a new 7 days, from the next request that is handed over. */
export const afterPerson = (state: SessionRepairState, now: number): SessionRepairState =>
    ({ ...state, troubleSince: undefined, opened: undefined, lastAsked: undefined, ...(state.pendingSince === undefined ? {} : { pendingSince: now }) });

/** A repair took place moments ago. */
export const renewedJustNow = (state: SessionRepairState, now: number): boolean => state.repairs.some((at) => within(at, now));

/** The peer asked us for a fresh session: allowed for a checked, unchanged contact, at most 3 times an hour. */
export const mayHonourRequest = (state: SessionRepairState, contact: RepairContact | undefined, now: number): boolean =>
    repairEligible(contact) && mayRepair(state, now);

/** True when the Olm wire message is a pre-key message (message_type 0): the start of a fresh session. */
export const isPreKeyWire = (wireText: string): boolean => {
    try { return (JSON.parse(wireText) as { message_type?: unknown }).message_type === 0; } catch { return false; }
};

/**
 * K3-304: the sender's Curve25519 key that a pre-key message names (Olm protocol 3, field 3), as base64url. It proves
 * nothing: only the opened message does. A start that names another key is never a reason to ask.
 */
export const senderKeyOfPreKeyWire = (wireText: string): string | undefined => {
    try {
        const { ciphertext } = JSON.parse(wireText) as { ciphertext?: unknown };
        if (!isPreKeyWire(wireText) || typeof ciphertext !== 'string') return undefined;
        const bytes = fromBase64Url(ciphertext.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
        if (bytes[0] !== 3) return undefined;
        for (let at = 1; at < bytes.length;) {
            const tag = bytes[at];
            let length = 0, shift = 0, byte: number;
            at += 1;
            do { byte = bytes[at]; at += 1; length += (byte & 0x7f) * 2 ** shift; shift += 7; } while (byte & 0x80 && shift < 35);
            if ((tag & 7) !== 2 || !Number.isInteger(length) || at + length > bytes.length) return undefined;
            if (tag === 0x1a) return length === 32 ? toBase64Url(bytes.slice(at, at + length)) : undefined;
            at += length;
        }
    } catch { /* not a message of this protocol */ }
    return undefined;
};
