/**
 * K3-304: what one accepted message, or one honoured request, does to the sessions of its contact, as pure rules.
 *
 * - A new session replaces the current one, which is kept for reading, and counts as a repair. Over the hourly limit the
 *   new session is only kept for reading. So is one that comes with an old message within 5 minutes of an answer: the
 *   contact writes on the answer's session.
 * - A message on a kept session is only read, except when both sides surely had both sessions (`mayReturn`): then the
 *   session becomes current again. It counts only when it was kept because of the limit, and only inside the limit.
 * - An answer (session start) leaves an arm set by a request 5 minutes at most. Any other message leaves that arm alone.
 *
 * The caller reads the records, asks here, and writes everything in one compare-and-swap that also covers what was read.
 */
import { afterAnswer, afterHonour, afterOpened, afterOtherSession, afterRepair, mayRepair, REPAIR_WINDOW_MS, SESSION_ARCHIVE_KEEP, SESSION_ARCHIVE_MAX_AGE_MS,
    type ArchivedSession, type SessionRepairState } from './sessionRepair';

export const SESSION_RETURN_KEEP = 3;
/** `answeredAt` of a session that came back: it came from an answer, but not moments ago. */
const CAME_BACK = 0;

export interface SessionPlaces { readonly state: SessionRepairState; readonly archive: readonly ArchivedSession[] }
/** `current`: the opened session is the current one from now on. */
export interface PlacedSession extends SessionPlaces { readonly current: boolean }

const withoutReturn = ({ mayReturn: _mayReturn, ...entry }: ArchivedSession): ArchivedSession => entry;

/** Kept sessions that may still read, a date from the future as now. */
export const readableArchive = (archive: readonly ArchivedSession[], now: number): ArchivedSession[] =>
    archive.map((entry) => entry.archivedAt > now ? { ...entry, archivedAt: now } : entry).filter((entry) => now - entry.archivedAt <= SESSION_ARCHIVE_MAX_AGE_MS);

/**
 * `newest` and the others, cut to the places of the three groups: 3 that may come back, 2 that were current, 2 that never
 * were; at most 7 days since they were first kept.
 */
const pruned = (newest: ArchivedSession | undefined, others: readonly ArchivedSession[], now: number): ArchivedSession[] => {
    let returning = 0;
    const kept = readableArchive([...(newest ? [newest] : []), ...others], now)
        .map((entry) => entry.mayReturn && (returning += 1) > SESSION_RETURN_KEEP ? withoutReturn(entry) : entry);
    const first = newest && kept[0];
    const best = [...kept].sort((left, right) => Number(right === first) - Number(left === first) || right.archivedAt - left.archivedAt);
    const stay = new Set([...best.filter((entry) => entry.mayReturn), ...best.filter((entry) => !entry.mayReturn && !entry.aside).slice(0, SESSION_ARCHIVE_KEEP),
        ...best.filter((entry) => !entry.mayReturn && entry.aside).slice(0, SESSION_ARCHIVE_KEEP)]);
    return kept.filter((entry) => stay.has(entry));
};

/** The current session was made by an answer at most 5 minutes ago. */
export const currentJustAnswered = ({ origin }: SessionRepairState, now: number): boolean =>
    origin?.answeredAt !== undefined && now >= origin.answeredAt && now - origin.answeredAt <= REPAIR_WINDOW_MS;

/**
 * The current session as a kept one. One that was kept before keeps its first date, so the 7 days never start again; one
 * that stayed current for longer than that is kept anew, but never comes back.
 */
const keptCurrent = (session: string, { origin }: SessionRepairState, now: number): ArchivedSession => {
    const first = Math.min(origin?.keptSince ?? now, now);
    const old = now - first > SESSION_ARCHIVE_MAX_AGE_MS;
    return { archivedAt: old ? now : first, session, ...(origin?.answeredAt !== undefined && !old ? { mayReturn: true as const } : {}) };
};

/** A new session that was allowed: `current` is the session it meets, `session` itself. */
export const placeNewSession = ({ state, archive }: SessionPlaces, current: string | undefined, session: string, answer: boolean, now: number): PlacedSession => {
    const oldAfterAnswer = !answer && current !== undefined && currentJustAnswered(state, now);
    if (oldAfterAnswer || !mayRepair(state, now)) {
        const settled = answer ? { armedUntil: afterAnswer(state, now).armedUntil } : {};
        return { current: false, state: { ...state, ...settled, windowOpenedAt: undefined },
            archive: pruned({ archivedAt: now, session, aside: true, ...(answer ? { mayReturn: true as const } : {}) }, archive, now) };
    }
    const repaired = afterRepair(state, now);
    return { current: true, state: { ...(answer ? afterAnswer(repaired, now) : repaired), origin: { answeredAt: answer ? now : undefined, askedAt: state.origin?.askedAt } },
        archive: pruned(current === undefined ? undefined : keptCurrent(current, state, now), archive, now) };
};

/**
 * A message on the kept session `kept`, which is `session` after it. `checked`: the contact is still checked. An answer
 * whose start message came after another message of it was taken for an old session until now, so it may still become current.
 */
export const placeKeptSession = ({ state, archive }: SessionPlaces, kept: ArchivedSession, current: string | undefined, session: string, answer: boolean, checked: boolean, now: number): PlacedSession => {
    const since = Math.min(kept.archivedAt, now), origin = state.origin;
    const lateStart = answer && since > Math.min(origin?.askedAt ?? -Infinity, now - 1);
    const advanced: ArchivedSession = { ...kept, session };
    const others = archive.filter((entry) => entry !== kept);
    if (checked && (kept.mayReturn || (lateStart && origin?.answeredAt === undefined)) && (!kept.aside || mayRepair(state, now))) {
        const counted = kept.aside ? afterRepair(state, now) : state;
        return { current: true, archive: pruned(current === undefined ? undefined : keptCurrent(current, state, now), others, now),
            state: { ...(kept.aside || answer ? afterAnswer(counted, now) : counted),
                // A return without a start message leaves the arm alone.
                ...(answer ? {} : { armedUntil: state.armedUntil }),
                origin: { answeredAt: kept.aside || lateStart ? now : CAME_BACK, keptSince: kept.aside ? undefined : since, askedAt: origin?.askedAt } } };
    }
    return { current: false, state: checked ? afterOtherSession(state, now) : state, archive: checked && lateStart ? pruned({ ...advanced, mayReturn: true }, others, now)
        : archive.map((entry) => entry === kept ? advanced : entry) };
};

/** A message on the current session. `existed`: false for the first message of a first session, which shows nothing yet. */
export const placeOnCurrent = (state: SessionRepairState, answer: boolean, existed: boolean, now: number): SessionRepairState => {
    const next = existed ? afterOpened(state, now) : state;
    return answer ? { ...afterAnswer(next, now), origin: { ...state.origin, answeredAt: now } } : next;
};

/**
 * An honoured request. `how`: a `fresh` session was written, the answer `continues` on the current one because that was
 * itself just made by an answer (both sides asked at once), or the session is only `dropped`. The contact asked, so it may
 * have lost every older session: none of them comes back.
 */
export const placeHonoured = ({ state, archive }: SessionPlaces, current: string, how: 'fresh' | 'continues' | 'dropped', now: number): SessionPlaces => {
    if (how === 'continues' && !currentJustAnswered(state, now)) throw new Error('The renewed session changed.');
    const others = archive.map(withoutReturn);
    return { state: { ...afterHonour(state, now), origin: how === 'continues' ? { ...state.origin, askedAt: now } : { answeredAt: how === 'fresh' ? now : undefined, askedAt: now } },
        archive: how === 'continues' ? pruned(undefined, others, now) : pruned(withoutReturn(keptCurrent(current, state, now)), others, now) };
};
