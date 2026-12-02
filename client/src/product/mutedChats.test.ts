import { currentMuteChoice, mutedRooms, muteStatusLabel, muteUntilFor, nextMuteExpiry, readMuteTimes, setChatMute } from './mutedChats';
import { isMuteActive, MUTE_EIGHT_HOURS_MS, MUTE_ONE_WEEK_MS, planIncomingMessage, shouldAlertCall } from './alerts';
import type { ProductSecureStorage } from './sessionStore';

const memoryStorage = () => {
  const records = new Map<string, ArrayBuffer>();
  const storage: ProductSecureStorage = { read: async (t, id) => records.get(`${t}/${id}`), write: async (t, id, value) => { records.set(`${t}/${id}`, value); } };
  return { storage, records };
};
const NOW = Date.UTC(2026, 11, 2, 21, 30);
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).buffer as ArrayBuffer;

describe('N1 per-chat mute store [unit test]', () => {
  it('starts empty, mutes and unmutes through the encrypted storage boundary', async () => {
    const { storage, records } = memoryStorage();
    expect(await readMuteTimes(storage)).toEqual({});
    expect(await setChatMute(storage, 'room-a', 'always', NOW)).toEqual({ 'room-a': null });
    expect(await setChatMute(storage, 'room-b', '8h', NOW)).toEqual({ 'room-a': null, 'room-b': NOW + MUTE_EIGHT_HOURS_MS });
    expect(await readMuteTimes(storage)).toEqual({ 'room-a': null, 'room-b': NOW + MUTE_EIGHT_HOURS_MS });
    expect(await setChatMute(storage, 'room-a', 'off', NOW)).toEqual({ 'room-b': NOW + MUTE_EIGHT_HOURS_MS });
    expect([...records.keys()]).toEqual(['product-muted-chats/all']);
  });
  it('seeds from the old plain preference list once (as Always), then the encrypted record wins', async () => {
    const { storage } = memoryStorage();
    expect(await readMuteTimes(storage, ['old'])).toEqual({ old: null });
    await setChatMute(storage, 'new', '1w', NOW, ['old']);
    expect(await readMuteTimes(storage, ['stale'])).toEqual({ old: null, new: NOW + MUTE_ONE_WEEK_MS });
  });
  it('migrates the first on/off record (a list of chats) to Always for each chat', async () => {
    const { storage } = memoryStorage();
    await storage.write('product-muted-chats', 'all', encode(['room-a', 'room-b', 7]));
    expect(await readMuteTimes(storage)).toEqual({ 'room-a': null, 'room-b': null });
    expect(mutedRooms(await readMuteTimes(storage), NOW + 10 * MUTE_ONE_WEEK_MS)).toEqual(['room-a', 'room-b']);
    await setChatMute(storage, 'room-c', '8h', NOW);
    expect(JSON.parse(new TextDecoder().decode(await storage.read('product-muted-chats', 'all')))).toEqual({ version: 2, until: { 'room-a': null, 'room-b': null, 'room-c': NOW + MUTE_EIGHT_HOURS_MS } });
  });
  it('reads a damaged record as empty instead of failing, and skips damaged end times', async () => {
    const { storage } = memoryStorage();
    await storage.write('product-muted-chats', 'all', new TextEncoder().encode('{not json').buffer as ArrayBuffer);
    expect(await readMuteTimes(storage, ['old'])).toEqual({});
    await storage.write('product-muted-chats', 'all', encode({ version: 2, until: { a: 'soon', b: -1, c: 1.5, d: null, e: NOW } }));
    expect(await readMuteTimes(storage)).toEqual({ d: null, e: NOW });
  });
  it('drops expired timed mutes on the next write and keeps at most 200 chats', async () => {
    const { storage } = memoryStorage();
    await setChatMute(storage, 'short', '8h', NOW);
    expect(await setChatMute(storage, 'other', 'always', NOW + MUTE_EIGHT_HOURS_MS)).toEqual({ other: null });
    for (let index = 0; index < 205; index++) await setChatMute(storage, `room-${index}`, 'always', NOW);
    const times = await readMuteTimes(storage);
    expect(Object.keys(times)).toHaveLength(200);
    expect(times['room-204']).toBeNull();
    expect(times.other).toBeUndefined();
  });
});

describe('timed mute expiry', () => {
  it('lasts exactly 8 hours or 1 week, and Always has no end', () => {
    expect(muteUntilFor('8h', NOW)).toBe(NOW + 28_800_000);
    expect(muteUntilFor('1w', NOW)).toBe(NOW + 604_800_000);
    expect(muteUntilFor('always', NOW)).toBeNull();
  });
  it('is muted until the end time and alerts again from the end time on', () => {
    const end = NOW + MUTE_EIGHT_HOURS_MS;
    expect(isMuteActive(end, end - 1)).toBe(true);
    expect(isMuteActive(end, end)).toBe(false);
    expect(isMuteActive(end, end + 1)).toBe(false);
    expect(isMuteActive(null, Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(isMuteActive(undefined, NOW)).toBe(false);
  });
  it('feeds the muted filter and the next refresh time', () => {
    const times = { a: NOW + 1000, b: null, c: NOW - 1, d: NOW + 5000 };
    expect(mutedRooms(times, NOW)).toEqual(['a', 'b', 'd']);
    expect(mutedRooms(times, NOW + 1000)).toEqual(['b', 'd']);
    expect(nextMuteExpiry(times, NOW)).toBe(NOW + 1000);
    expect(nextMuteExpiry(times, NOW + 1000)).toBe(NOW + 5000);
    expect(nextMuteExpiry({ b: null }, NOW)).toBeUndefined();
  });
  it('alerts honour the end time: no sound or notification while muted, both again after it ends', () => {
    const end = NOW + MUTE_EIGHT_HOURS_MS;
    const plan = (now: number) => planIncomingMessage({ roomId: 'a', pageVisible: false, muted: isMuteActive(end, now), soundsEnabled: true, notificationsEnabled: true });
    expect(plan(end - 1)).toEqual({ unread: true, sound: false, notify: false });
    expect(plan(end)).toEqual({ unread: true, sound: true, notify: true });
    const call = (now: number) => shouldAlertCall({ pageVisible: false, pageFocused: false, muted: isMuteActive(end, now), notificationsEnabled: true, permission: 'granted' });
    expect(call(end - 1)).toBe(false);
    expect(call(end)).toBe(true);
  });
  it('preselects Always only when the chat is muted with no end time', () => {
    expect(currentMuteChoice(null, true)).toBe('always');
    expect(currentMuteChoice(undefined, true)).toBe('always');
    expect(currentMuteChoice(NOW + 1000, true)).toBeUndefined();
    expect(currentMuteChoice(undefined, false)).toBeUndefined();
  });
  it('says how long a chat stays muted', () => {
    expect(muteStatusLabel(null, NOW)).toBe('Muted');
    expect(muteStatusLabel(undefined, NOW)).toBeUndefined();
    expect(muteStatusLabel(NOW - 1, NOW)).toBeUndefined();
    expect(muteStatusLabel(NOW + MUTE_ONE_WEEK_MS, NOW, 'en-US')).toMatch(/^Muted until \w{3},? \d{1,2}:\d{2}/);
  });
});
