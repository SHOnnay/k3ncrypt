import type { ProductSecureStorage } from './sessionStore';
import { isMuteActive, MUTE_EIGHT_HOURS_MS, MUTE_ONE_WEEK_MS, type MuteUntil } from './alerts';

/**
 * N1: per-chat mute, kept in the encrypted vault like other private records (never plain localStorage).
 * Each muted chat has an end time (8 hours, 1 week) or none (Always). The first version stored a plain list
 * of muted chats; a list is read as Always for each chat in it, so older mutes keep working unchanged.
 */
const TYPE = 'product-muted-chats';
const ID = 'all';
const MAX_CHATS = 200;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type MuteChoice = '8h' | '1w' | 'always' | 'off';
export type MuteTimes = Readonly<Record<string, MuteUntil>>;
export const MUTE_CHOICES: ReadonlyArray<{ choice: Exclude<MuteChoice, 'off'>; label: string }> = [
  { choice: '8h', label: '8 hours' }, { choice: '1w', label: '1 week' }, { choice: 'always', label: 'Always' },
];

export const muteUntilFor = (choice: Exclude<MuteChoice, 'off'>, now: number): MuteUntil =>
  choice === '8h' ? now + MUTE_EIGHT_HOURS_MS : choice === '1w' ? now + MUTE_ONE_WEEK_MS : null;

const fromList = (list: readonly unknown[]): Record<string, MuteUntil> =>
  Object.fromEntries(list.filter((item): item is string => typeof item === 'string').slice(0, MAX_CHATS).map((roomId) => [roomId, null]));

const parse = (bytes: ArrayBuffer | undefined): Record<string, MuteUntil> | undefined => {
  if (!bytes) return undefined;
  try {
    const value = JSON.parse(decoder.decode(new Uint8Array(bytes))) as unknown;
    if (Array.isArray(value)) return fromList(value);
    const until = value && typeof value === 'object' ? (value as { until?: unknown }).until : undefined;
    if (!until || typeof until !== 'object' || Array.isArray(until)) return {};
    const entries = Object.entries(until as Record<string, unknown>)
      .filter(([, end]) => end === null || (typeof end === 'number' && Number.isSafeInteger(end) && end > 0))
      .slice(0, MAX_CHATS);
    return Object.fromEntries(entries) as Record<string, MuteUntil>;
  } catch { return {}; }
};

/** `legacy` is the old plain-localStorage list; it seeds the encrypted record once (as Always) and is then ignored. */
export const readMuteTimes = async (storage: ProductSecureStorage, legacy: readonly string[] = []): Promise<MuteTimes> =>
  parse(await storage.read(TYPE, ID)) ?? fromList(Array.from(new Set(legacy)));

/** Chats muted at `now`. Expired timed mutes are not muted. */
export const mutedRooms = (times: MuteTimes, now: number): string[] => Object.keys(times).filter((roomId) => isMuteActive(times[roomId], now));

/** The next moment a timed mute ends, so the screen can refresh then. */
export const nextMuteExpiry = (times: MuteTimes, now: number): number | undefined =>
  Object.values(times).reduce<number | undefined>((soonest, end) => typeof end === 'number' && end > now && (soonest === undefined || end < soonest) ? end : soonest, undefined);

export const setChatMute = async (storage: ProductSecureStorage, roomId: string, choice: MuteChoice, now: number, legacy: readonly string[] = []): Promise<MuteTimes> => {
  const current = await readMuteTimes(storage, legacy);
  // Expired timed mutes are dropped on every write, so the record never grows with chats nobody muted any more.
  const kept = Object.entries(current).filter(([id, end]) => id !== roomId && isMuteActive(end, now));
  const next = Object.fromEntries(choice === 'off' ? kept : [...kept, [roomId, muteUntilFor(choice, now)] as const].slice(-MAX_CHATS)) as Record<string, MuteUntil>;
  await storage.write(TYPE, ID, encoder.encode(JSON.stringify({ version: 2, until: next })).buffer as ArrayBuffer);
  return next;
};

/** The length to preselect in the mute dialog: Always is known; a timed mute's length is not stored. */
export const currentMuteChoice = (until: MuteUntil | undefined, mutedNow: boolean): Exclude<MuteChoice, 'off'> | undefined =>
  mutedNow && (until === null || until === undefined) ? 'always' : undefined;

/** Plain words for how long a chat stays muted. */
export const muteStatusLabel = (until: MuteUntil | undefined, now: number, locale?: string): string | undefined => {
  if (!isMuteActive(until, now)) return undefined;
  if (until === null || until === undefined) return 'Muted';
  const end = new Date(until);
  const sameDay = end.toDateString() === new Date(now).toDateString();
  const when = new Intl.DateTimeFormat(locale, sameDay ? { hour: 'numeric', minute: '2-digit' } : { weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(end);
  return `Muted until ${when}`;
};
