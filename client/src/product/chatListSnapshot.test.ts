import { CHAT_LIST_MAX_ENTRIES, decodeChatList, dropChatListEntry, entryFromHistory, entryFromMessage, mergeChatList, orderByActivity, previewText, readChatList, saveChatList, withoutRooms, type ChatListEntry } from './chatListSnapshot';
import { TestProductStorage } from './testStorage';
import type { Message } from '../types/index';

const room = (n: number) => `${n.toString(16).padStart(8, '0')}-1111-4111-8111-111111111111`;
const A = room(1); const B = room(2); const C = room(3);
const T = Date.UTC(2026, 11, 2, 21, 0);
const message = (extra: Partial<Message> = {}): Message => ({ id: 'm', sender: 'x', text: 'Hello', type: 'received', timestamp: new Date(T), ...extra });
const entry = (at: number, preview = 'Hi', extra: Partial<ChatListEntry> = {}): ChatListEntry => ({ kind: 'text', preview, at, outgoing: false, ...extra });

describe('Gap 1 chat list snapshot: entries', () => {
  it('keeps one line of at most 64 characters', () => {
    expect(previewText('Line one\nline two\r\n\tthree')).toBe('Line one line two three');
    expect(previewText('x'.repeat(100))).toHaveLength(64);
    expect(Array.from(previewText('🙂'.repeat(70)))).toHaveLength(64);
    expect(previewText('a\u2028b')).toBe('a b');
  });
  it('strips bidi controls and C1 controls so a preview cannot reorder the row', () => {
    const tricky = 'pay \u202Eevil\u202C now \u2066x\u2069 \u200Ey\u200F \u0085z\u009B';
    const clean = previewText(tricky);
    expect(clean).not.toMatch(/[\u0080-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
    expect(clean).toBe('pay evil now x y z');
  });
  it('never holds a protected payload reference', () => {
    const reference = 'k3ncrypt-file-v1:eyJ0cmFuc2Zlcklk.secretpart';
    expect(entryFromMessage(message({ text: reference }))).toMatchObject({ kind: 'file', preview: 'Protected file' });
    expect(entryFromMessage(message({ text: 'Protected image', media: { kind: 'image', reference } }))).toMatchObject({ kind: 'file', preview: 'Protected image' });
    expect(entryFromMessage(message({ text: 'k3ncrypt-media-v1:abc' }))).toMatchObject({ kind: 'system', preview: 'Protected message' });
    expect(entryFromMessage(message({ text: `see ${reference} now` }))!.preview).toBe('see Protected file now');
    for (const text of [reference, `x ${reference}`, 'k3ncrypt-profile-v2:abc', `line\nk3ncrypt-file-${'z'.repeat(80)}`]) {
      expect(entryFromMessage(message({ text }))!.preview).not.toMatch(/k3ncrypt-/);
    }
    expect(decodeChatList(new TextEncoder().encode(JSON.stringify({ version: 1, chats: { [A]: { k: 'text', p: 'k3ncrypt-file-abc', t: T, o: false } } })).buffer as ArrayBuffer)[A].preview).toBe('Protected file');
  });
  it('records calls, direction and the relay state of your own messages', () => {
    expect(entryFromMessage(message({ callEvent: { mode: 'video', outcome: 'missed', direction: 'incoming' } }))).toEqual({ kind: 'call', preview: 'Missed video call', at: T, outgoing: false });
    expect(entryFromMessage(message({ type: 'sent', delivery: 'accepted', relayAccepted: true }))).toMatchObject({ outgoing: true, delivery: 'sent' });
    expect(entryFromMessage(message({ type: 'sent', delivery: 'accepted' }))).toMatchObject({ delivery: 'pending' });
    expect(entryFromMessage(message({ type: 'sent', delivery: 'failed' }))).toMatchObject({ delivery: 'failed' });
    expect(entryFromMessage(message({ type: 'sent', delivery: 'held' }))).toMatchObject({ delivery: 'held' });
    expect(entryFromMessage(message())).not.toHaveProperty('delivery');
    expect(entryFromMessage(message({ timestamp: new Date(NaN) }))).toBeUndefined();
  });
  it('takes the newest event of a loaded history', () => {
    expect(entryFromHistory([message({ text: 'late', timestamp: new Date(T + 5) }), message({ text: 'early' })])!.preview).toBe('late');
    expect(entryFromHistory([message({ text: 'first' }), message({ text: 'second' })])!.preview).toBe('second');
    expect(entryFromHistory([])).toBeUndefined();
  });
});

describe('Gap 1 chat list snapshot: merge, order, bounds, removal', () => {
  it('lets a newer or equally new event win and never moves a row back', () => {
    const start = { [A]: entry(T, 'old') };
    expect(mergeChatList(start, { [A]: entry(T + 1, 'new') })[A].preview).toBe('new');
    expect(mergeChatList(start, { [A]: entry(T - 1, 'older') })).toBe(start);
    expect(mergeChatList(start, { [A]: entry(T, 'old') })).toBe(start);
    const sent = { [A]: entry(T, 'mine', { outgoing: true, delivery: 'pending' }) };
    expect(mergeChatList(sent, { [A]: entry(T, 'mine', { outgoing: true, delivery: 'sent' }) })[A].delivery).toBe('sent');
    expect(mergeChatList(start, { legacy: entry(T + 9), [B]: undefined })).toBe(start);
  });
  it('never rolls a delivery state back for the same message (pending < held/failed < sent)', () => {
    const mine = (delivery: ChatListEntry['delivery']) => entry(T, 'mine', { outgoing: true, delivery });
    const sent = { [A]: mine('sent') };
    expect(mergeChatList(sent, { [A]: mine('pending') })).toBe(sent);
    expect(mergeChatList(sent, { [A]: mine('failed') })).toBe(sent);
    expect(mergeChatList({ [A]: mine('failed') }, { [A]: mine('pending') })[A].delivery).toBe('failed');
    expect(mergeChatList({ [A]: mine('held') }, { [A]: mine('sent') })[A].delivery).toBe('sent');
    // A different message at the same moment, or a later one, still replaces the row.
    expect(mergeChatList(sent, { [A]: entry(T, 'other', { outgoing: true, delivery: 'pending' }) })[A].preview).toBe('other');
    expect(mergeChatList(sent, { [A]: entry(T + 1, 'mine', { outgoing: true, delivery: 'pending' }) })[A].delivery).toBe('pending');
  });
  it('orders rows by last activity, and chats without an event by when they were saved', () => {
    const chats = [{ roomId: A, updatedAt: 50 }, { roomId: B, updatedAt: 40 }, { roomId: C, updatedAt: T + 10 }];
    expect(orderByActivity(chats, { [A]: entry(T), [B]: entry(T + 20) }).map((item) => item.roomId)).toEqual([B, C, A]);
    expect(orderByActivity(chats, {}).map((item) => item.roomId)).toEqual([C, A, B]);
  });
  it('keeps the newest 200 chats', () => {
    const many = Object.fromEntries(Array.from({ length: CHAT_LIST_MAX_ENTRIES + 5 }, (_, index) => [room(index + 10), entry(T + index)]));
    const merged = mergeChatList({}, many);
    expect(Object.keys(merged)).toHaveLength(CHAT_LIST_MAX_ENTRIES);
    expect(merged[room(10)]).toBeUndefined();
    expect(merged[room(CHAT_LIST_MAX_ENTRIES + 14)]).toBeDefined();
  });
  it('saves through the encrypted storage boundary only, merges with another tab and drops removed chats', async () => {
    const storage = new TestProductStorage();
    await saveChatList(storage, { [A]: entry(T, 'from tab one') });
    await saveChatList(storage, { [B]: entry(T + 1, 'from tab two') });
    expect(Object.keys(await readChatList(storage)).sort()).toEqual([A, B]);
    expect([...storage.records.keys()]).toEqual(['product-chat-list:v1']);
    expect(await saveChatList(storage, { [C]: entry(T) }, [A])).not.toHaveProperty(A);
    expect(await dropChatListEntry(storage, B)).toEqual({ [C]: entry(T) });
    expect(await readChatList(storage)).toEqual({ [C]: entry(T) });
    expect(withoutRooms({ [C]: entry(T) }, [A])).toEqual({ [C]: entry(T) });
  });
  it('reads a damaged record as empty', async () => {
    const storage = new TestProductStorage();
    await storage.write('product-chat-list', 'v1', new TextEncoder().encode('{nope').buffer as ArrayBuffer);
    expect(await readChatList(storage)).toEqual({});
    await storage.put('product-chat-list', 'v1', { version: 1, chats: { [A]: { k: 'text', p: 'ok', t: T, o: true, d: 'sent' }, bad: { k: 'text', p: 'x', t: T, o: false }, [B]: { k: 'odd', p: 'x', t: T, o: false } } });
    expect(await readChatList(storage)).toEqual({ [A]: entry(T, 'ok', { outgoing: true, delivery: 'sent' }) });
  });
  it('gives nothing while the vault is locked and never writes after a failed read', async () => {
    const writes: string[] = [];
    const locked = { read: async () => { throw new Error('locked'); }, write: async (type: string) => { writes.push(type); } };
    expect(await readChatList(locked)).toEqual({});
    await expect(saveChatList(locked, { [A]: entry(T) })).rejects.toThrow('locked');
    await expect(dropChatListEntry(locked, A)).rejects.toThrow('locked');
    expect(writes).toEqual([]);
  });
  it('replaces only a missing or damaged record, and skips the write when nothing changed', async () => {
    const storage = new TestProductStorage();
    const writes: string[] = [];
    const write = storage.write; storage.write = async (type, id, value) => { writes.push(type); return write(type, id, value); };
    await storage.write('product-chat-list', 'v1', new TextEncoder().encode('{nope').buffer as ArrayBuffer);
    writes.length = 0;
    await saveChatList(storage, { [A]: entry(T) });
    expect(writes).toHaveLength(1);
    await saveChatList(storage, { [A]: entry(T) });
    await saveChatList(storage, { [A]: entry(T - 5, 'older') });
    expect(writes).toHaveLength(1);
    await dropChatListEntry(storage, B);
    expect(writes).toHaveLength(1);
  });
});
