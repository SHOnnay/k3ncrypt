/**
 * K3-307 automatic session repair: the owner-approved limits, as pure rules.
 *
 * - A repair is requested only after an undecryptable message from a contact that is checked and unchanged.
 * - A fresh pre-key session from that contact is accepted automatically only while a repair window is open
 *   (at most 5 minutes after that undecryptable message) or while this device waits for the answer to a request it sent
 *   (K3-308, ADR 0010 Amendment B (a): until a fresh session is accepted, at most 7 days), only when it is signed by the
 *   SAME identity key that was checked (unchanged), and at most 3 times per contact per hour. Anything else goes to the
 *   identity-change check.
 * - The request is content-free; nothing about the message is sent.
 */
export const SESSION_REPAIR_RECORD = 'conversation-session-repair';
export const REPAIR_WINDOW_MS = 5 * 60_000;
export const REPAIR_MAX_PER_HOUR = 3;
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
export interface ArchivedSession { readonly archivedAt: number; readonly session: string }

/** The stored archive entries, newest first; corrupt input reads as empty. */
export const readSessionArchive = (existing: ArrayBuffer | undefined): ArchivedSession[] => {
    try {
        const parsed: unknown = existing ? JSON.parse(new TextDecoder().decode(existing)) : [];
        return Array.isArray(parsed) ? parsed.filter((item): item is ArchivedSession =>
            Boolean(item) && Number.isSafeInteger(item.archivedAt) && typeof item.session === 'string') : [];
    } catch { return []; }
};

/** The archive after adding `session` (base64url of the stored session record): newest first, bounded. Corrupt input starts empty. */
export const appendSessionArchive = (existing: ArrayBuffer | undefined, session: string, now: number): ArchivedSession[] => {
    return [{ archivedAt: now, session }, ...readSessionArchive(existing)]
        .filter((item) => item.archivedAt <= now && now - item.archivedAt <= SESSION_ARCHIVE_MAX_AGE_MS)
        .slice(0, SESSION_ARCHIVE_KEEP);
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
    /** A request was sent: a fresh session from the pinned key is accepted until then (used up by the first one). */
    readonly armedUntil?: number;
    /** A request is wanted since then but has not reached the contact yet (offline, unknown or without the feature). */
    readonly pendingSince?: number;
}

export interface RepairContact {
    readonly verification: string;
    readonly changeStatus: string;
    readonly identityId?: string;
}

export const emptyRepairState = (): SessionRepairState => ({ version: 1, requests: [], repairs: [] });

const recent = (times: readonly number[], now: number): number[] => times.filter((t) => Number.isFinite(t) && t <= now && now - t < HOUR_MS);

export const parseRepairState = (bytes: ArrayBuffer | undefined): SessionRepairState => {
    if (!bytes) return emptyRepairState();
    try {
        const value = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
        if (value?.version !== 1 || !Array.isArray(value.requests) || !Array.isArray(value.repairs)) return emptyRepairState();
        const nums = (list: unknown[]): number[] => list.filter((t): t is number => typeof t === 'number' && Number.isFinite(t)).slice(-16);
        const time = (name: 'windowOpenedAt' | 'armedUntil' | 'pendingSince') =>
            typeof value[name] === 'number' && Number.isFinite(value[name]) ? { [name]: value[name] as number } : {};
        return { version: 1, requests: nums(value.requests), repairs: nums(value.repairs),
            ...time('windowOpenedAt'), ...time('armedUntil'), ...time('pendingSince') };
    } catch { return emptyRepairState(); }
};

export const encodeRepairState = (state: SessionRepairState): ArrayBuffer => new TextEncoder().encode(JSON.stringify(state)).buffer as ArrayBuffer;

/** Only a checked, unchanged contact can take part in automatic repair. */
export const repairEligible = (contact: RepairContact | undefined): contact is RepairContact =>
    Boolean(contact && contact.verification === 'verified' && contact.changeStatus === 'unchanged' && contact.identityId);

/**
 * After an undecryptable message: open (or refresh) the window, and say whether a request is wanted. The request itself
 * is counted when it is sent (`beginRepairRequest`), which may be later: the contact can be offline.
 */
export const onUndecryptable = (state: SessionRepairState, contact: RepairContact | undefined, now: number): { next: SessionRepairState; send: boolean } => {
    if (!repairEligible(contact)) return { next: state, send: false };
    const requests = recent(state.requests, now);
    const repairs = recent(state.repairs, now);
    const windowAlreadyOpen = state.windowOpenedAt !== undefined && now - state.windowOpenedAt <= REPAIR_WINDOW_MS && now >= state.windowOpenedAt;
    const send = !windowAlreadyOpen && requests.length < REPAIR_MAX_PER_HOUR && repairs.length < REPAIR_MAX_PER_HOUR;
    return { next: { ...state, windowOpenedAt: windowAlreadyOpen ? state.windowOpenedAt : now, requests, repairs, ...(send ? { pendingSince: now } : {}) }, send };
};

/** True while a wanted request has not reached the contact and is not too old to matter. */
export const repairRequestWaiting = (state: SessionRepairState, now: number): boolean =>
    state.pendingSince !== undefined && now >= state.pendingSince && now - state.pendingSince <= REPAIR_ANSWER_WAIT_MS;

/** The state to store before a request goes out (counted, and armed for the answer), or undefined when none may be sent. */
export const beginRepairRequest = (state: SessionRepairState, contact: RepairContact | undefined, now: number): SessionRepairState | undefined => {
    if (!repairEligible(contact) || !repairRequestWaiting(state, now)) return undefined;
    const requests = recent(state.requests, now);
    const repairs = recent(state.repairs, now);
    if (requests.length >= REPAIR_MAX_PER_HOUR || repairs.length >= REPAIR_MAX_PER_HOUR) return undefined;
    return { ...state, windowOpenedAt: now, requests: [...requests, now], repairs, armedUntil: now + REPAIR_ANSWER_WAIT_MS };
};

/** The request reached the contact (or is no longer wanted): nothing is left to send; the arm stays. */
export const withoutPendingRequest = ({ pendingSince: _sent, ...state }: SessionRepairState): SessionRepairState => state;

export type RepairDecision = 'accept' | 'no-window' | 'not-eligible' | 'different-key' | 'rate-limited';

/** May a fresh pre-key session from this sender replace the current one? */
export const decideRepair = (state: SessionRepairState, contact: RepairContact | undefined, senderFingerprint: string, now: number): RepairDecision => {
    if (!repairEligible(contact)) return 'not-eligible';
    if (contact.identityId !== senderFingerprint) return 'different-key';
    const windowOpen = state.windowOpenedAt !== undefined && now >= state.windowOpenedAt && now - state.windowOpenedAt <= REPAIR_WINDOW_MS;
    // The lower bound refuses an arm from the future (a clock set back), as the window does.
    const armed = state.armedUntil !== undefined && now <= state.armedUntil && state.armedUntil - now <= REPAIR_ANSWER_WAIT_MS;
    if (!windowOpen && !armed) return 'no-window';
    if (recent(state.repairs, now).length >= REPAIR_MAX_PER_HOUR) return 'rate-limited';
    return 'accept';
};

/** After an accepted repair: the window closes, the arm is used up, and the repair counts toward the hourly limit. */
export const afterRepair = (state: SessionRepairState, now: number): SessionRepairState =>
    ({ version: 1, requests: recent(state.requests, now), repairs: [...recent(state.repairs, now), now] });

/** After honouring the contact's request: it counts toward the hourly limit; this device's own request keeps waiting. */
export const afterHonour = (state: SessionRepairState, now: number): SessionRepairState =>
    ({ ...state, requests: recent(state.requests, now), repairs: [...recent(state.repairs, now), now] });

/** ADR 0010 "both sides request at once": a session renewed inside the window already answers another request. */
export const renewedJustNow = (state: SessionRepairState, now: number): boolean =>
    state.repairs.some((at) => at <= now && now - at <= REPAIR_WINDOW_MS);

/** The peer asked us for a fresh session: allowed for a checked, unchanged contact, at most 3 times an hour. */
export const mayHonourRequest = (state: SessionRepairState, contact: RepairContact | undefined, now: number): boolean =>
    repairEligible(contact) && recent(state.repairs, now).length < REPAIR_MAX_PER_HOUR;

/** True when the Olm wire message is a pre-key message (message_type 0): the start of a fresh session. */
export const isPreKeyWire = (wireText: string): boolean => {
    try { return (JSON.parse(wireText) as { message_type?: unknown }).message_type === 0; } catch { return false; }
};
