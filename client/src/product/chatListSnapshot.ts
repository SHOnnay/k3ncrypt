import { callRowSummary } from './callHistory';
import type { ProductSecureStorage } from './sessionStore';
import type { Message } from '../types/index';

/**
 * Gap 1: what each chat list row shows without opening the chat (like Android ChatListSnapshot): the kind of the
 * last event, a short preview, its time, who sent it and, for your own messages, the relay state. Stored only in
 * the encrypted vault as one record; held in memory only while unlocked. Never a raw protected payload.
 */
const TYPE = 'product-chat-list';
const ID = 'v1';
export const CHAT_LIST_MAX_ENTRIES = 200;
export const CHAT_LIST_PREVIEW_MAX = 64;
const roomPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type ChatListKind = 'text' | 'file' | 'call' | 'system';
/** `sent`: the relay accepted it (one tick). The web client has no recipient receipt, so there is no second tick. */
export type ChatListDelivery = 'pending' | 'sent' | 'failed' | 'held';
export interface ChatListEntry {
  readonly kind: ChatListKind;
  readonly preview: string;
  /** Milliseconds since the epoch. */
  readonly at: number;
  readonly outgoing: boolean;
  readonly delivery?: ChatListDelivery;
}
export type ChatListSnapshot = Readonly<Record<string, ChatListEntry>>;

const PAYLOAD = /k3ncrypt-[A-Za-z0-9._:~+/=-]*/g;
/** One line, at most 64 characters, never a protected reference, no control or bidi-override characters. */
export const previewText = (text: string): string => {
  const flat = text.replace(PAYLOAD, (token) => token.startsWith('k3ncrypt-file-') ? 'Protected file' : 'Protected message').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length > CHAT_LIST_PREVIEW_MAX ? chars.slice(0, CHAT_LIST_PREVIEW_MAX).join('') : flat;
};

const deliveryOf = (message: Message): ChatListDelivery =>
  message.delivery === 'failed' ? 'failed' : message.delivery === 'held' ? 'held' : message.delivery === 'accepted' && message.relayAccepted ? 'sent' : 'pending';

/** The row entry for one message, or nothing when the message has no usable time. */
export const entryFromMessage = (message: Message): ChatListEntry | undefined => {
  const at = message.timestamp instanceof Date ? message.timestamp.getTime() : NaN;
  if (!Number.isSafeInteger(at) || at <= 0) return undefined;
  if (message.callEvent) return { kind: 'call', preview: callRowSummary(message.callEvent).title, at, outgoing: message.callEvent.direction === 'outgoing' };
  const outgoing = message.type === 'sent';
  const delivery = outgoing ? { delivery: deliveryOf(message) } : {};
  const text = message.text.trim();
  if (message.media || text.startsWith('k3ncrypt-file-')) {
    const kind = message.media?.kind;
    return { kind: 'file', preview: kind === 'image' || kind === 'voice' || kind === 'video' ? `Protected ${kind}` : 'Protected file', at, outgoing, ...delivery };
  }
  if (text.startsWith('k3ncrypt-')) return { kind: 'system', preview: 'Protected message', at, outgoing, ...delivery };
  return { kind: 'text', preview: previewText(message.text), at, outgoing, ...delivery };
};

/** Last entry of a loaded history (the newest by time; ties go to the later message). */
export const entryFromHistory = (messages: readonly Message[]): ChatListEntry | undefined => {
  let best: ChatListEntry | undefined;
  for (const message of messages) {
    const entry = entryFromMessage(message);
    if (entry && (!best || entry.at >= best.at)) best = entry;
  }
  return best;
};

const sameMessage = (left: ChatListEntry, right: ChatListEntry): boolean =>
  left.kind === right.kind && left.preview === right.preview && left.at === right.at && left.outgoing === right.outgoing;
const sameEntry = (left: ChatListEntry | undefined, right: ChatListEntry): boolean => !!left && sameMessage(left, right) && left.delivery === right.delivery;
/** Delivery only moves forward for one message, so a tab that saw less cannot roll a tick back. */
const deliveryRank = (delivery: ChatListDelivery | undefined): number => delivery === 'sent' ? 2 : delivery === 'failed' || delivery === 'held' ? 1 : 0;

/** The newest bounded entries, by time. */
const bounded = (entries: Record<string, ChatListEntry>): Record<string, ChatListEntry> => {
  const list = Object.entries(entries);
  if (list.length <= CHAT_LIST_MAX_ENTRIES) return entries;
  return Object.fromEntries(list.sort(([, a], [, b]) => b.at - a.at).slice(0, CHAT_LIST_MAX_ENTRIES));
};

/**
 * A newer (or equally new) event replaces the saved one, so a delivery change on the last message shows; an older
 * one never does, so a partly loaded history cannot move a row back. Returns the same object when nothing changed.
 */
export const mergeChatList = (current: ChatListSnapshot, updates: Readonly<Record<string, ChatListEntry | undefined>>): ChatListSnapshot => {
  let next: Record<string, ChatListEntry> | undefined;
  for (const [roomId, entry] of Object.entries(updates)) {
    if (!entry || !roomPattern.test(roomId)) continue;
    const saved = (next ?? current)[roomId];
    if (saved && (entry.at < saved.at || sameEntry(saved, entry))) continue;
    if (saved && sameMessage(saved, entry) && deliveryRank(entry.delivery) < deliveryRank(saved.delivery)) continue;
    next ??= { ...current };
    next[roomId] = entry;
  }
  return next ? bounded(next) : current;
};

export const withoutRooms = (current: ChatListSnapshot, roomIds: readonly string[]): ChatListSnapshot => {
  if (!roomIds.some((roomId) => roomId in current)) return current;
  const drop = new Set(roomIds);
  return Object.fromEntries(Object.entries(current).filter(([roomId]) => !drop.has(roomId)));
};

const validEntry = (value: unknown): ChatListEntry | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  const item = value as Record<string, unknown>;
  if (!['text', 'file', 'call', 'system'].includes(String(item.k)) || typeof item.p !== 'string' || typeof item.t !== 'number' || !Number.isSafeInteger(item.t) || item.t <= 0 || typeof item.o !== 'boolean') return undefined;
  if (item.d !== undefined && !['pending', 'sent', 'failed', 'held'].includes(String(item.d))) return undefined;
  return { kind: item.k as ChatListKind, preview: previewText(item.p), at: item.t, outgoing: item.o, ...(item.d ? { delivery: item.d as ChatListDelivery } : {}) };
};

export const decodeChatList = (bytes: ArrayBuffer | undefined): ChatListSnapshot => {
  if (!bytes) return {};
  try {
    const value = JSON.parse(decoder.decode(new Uint8Array(bytes))) as { version?: unknown; chats?: unknown };
    if (value?.version !== 1 || !value.chats || typeof value.chats !== 'object' || Array.isArray(value.chats)) return {};
    const entries: Record<string, ChatListEntry> = {};
    for (const [roomId, raw] of Object.entries(value.chats as Record<string, unknown>)) {
      const entry = roomPattern.test(roomId) ? validEntry(raw) : undefined;
      if (entry) entries[roomId] = entry;
    }
    return bounded(entries);
  } catch { return {}; }
};

const encodeChatList = (snapshot: ChatListSnapshot): ArrayBuffer => encoder.encode(JSON.stringify({
  version: 1,
  chats: Object.fromEntries(Object.entries(bounded({ ...snapshot })).map(([roomId, e]) => [roomId, { k: e.kind, p: e.preview, t: e.at, o: e.outgoing, ...(e.delivery ? { d: e.delivery } : {}) }])),
})).buffer as ArrayBuffer;

/** A damaged record reads as empty; rows then fall back to "Saved on this device" until the next event. */
export const readChatList = async (storage: ProductSecureStorage): Promise<ChatListSnapshot> => {
  try { return decodeChatList(await storage.read(TYPE, ID)); } catch { return {}; }
};

const sameBytes = (left: ArrayBuffer | undefined, right: ArrayBuffer): boolean => {
  if (!left || left.byteLength !== right.byteLength) return false;
  const a = new Uint8Array(left); const b = new Uint8Array(right);
  return a.every((byte, index) => byte === b[index]);
};

/**
 * Merges with what is saved (another tab may have written newer rows), drops removed chats, and writes, but only
 * when that changes the record. A read that fails (locked, busy) writes nothing; only a missing or damaged record
 * is replaced.
 */
export const saveChatList = async (storage: ProductSecureStorage, snapshot: ChatListSnapshot, removed: readonly string[] = []): Promise<ChatListSnapshot> => {
  const bytes = await storage.read(TYPE, ID);
  const merged = withoutRooms(mergeChatList(decodeChatList(bytes), snapshot), removed);
  const next = encodeChatList(merged);
  if (!sameBytes(bytes, next)) await storage.write(TYPE, ID, next);
  return merged;
};

/** Removing a contact drops its row from the saved record at once. */
export const dropChatListEntry = async (storage: ProductSecureStorage, roomId: string): Promise<ChatListSnapshot> => {
  const current = decodeChatList(await storage.read(TYPE, ID));
  const next = withoutRooms(current, [roomId]);
  if (next !== current) await storage.write(TYPE, ID, encodeChatList(next));
  return next;
};

/** Most recent activity first; a chat with no event yet sorts by when its record last changed. */
export const orderByActivity = <T extends { roomId: string; updatedAt: number }>(conversations: readonly T[], snapshot: ChatListSnapshot): T[] =>
  conversations.map((conversation, index) => ({ conversation, index, at: snapshot[conversation.roomId]?.at ?? conversation.updatedAt }))
    .sort((left, right) => right.at - left.at || left.index - right.index).map((item) => item.conversation);
