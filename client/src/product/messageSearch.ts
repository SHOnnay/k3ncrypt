/**
 * In-memory search over the decrypted history this tab already reads while unlocked. Nothing is written to
 * storage, logged or sent: the index lives in memory and is cleared on lock. File, media, call and other
 * protected messages never show their raw reference.
 */
import { cleanLine, foldText, foldWithMap, matchRanges, snippetAround, type FoldedText, type Range } from './searchText';

export interface SearchableMessage {
  id: string;
  sender: string;
  text: string;
  type: 'sent' | 'received';
  timestamp: Date | string;
  media?: unknown;
  callEvent?: unknown;
}

interface IndexedMessage {
  roomId: string;
  id: string;
  sender: string;
  outgoing: boolean;
  at: number;
  text: string;
  folded: FoldedText;
  /** Placeholder spans ("Protected file") that a query must not match. */
  shielded: Range[];
}

export interface MessageHit {
  roomId: string;
  messageId: string;
  sender: string;
  outgoing: boolean;
  at: number;
  snippet: string;
  ranges: Range[];
}

export interface MessageSearchResult { total: number; hits: MessageHit[] }

const PREFIX = 'k3ncrypt-';
const OPEN = '{[(';
const CLOSE = '}])';

/** End of a protected reference that starts at `start`: to the next space, or past a JSON body that contains spaces. */
export const payloadEnd = (text: string, start: number): number => {
  let depth = 0;
  let quoted = false;
  let at = start;
  for (; at < text.length; at += 1) {
    const char = text[at];
    if (quoted) { if (char === '\\') at += 1; else if (char === '"') quoted = false; continue; }
    if (char === '"' && depth > 0) { quoted = true; continue; }
    if (OPEN.includes(char)) depth += 1;
    else if (CLOSE.includes(char) && depth > 0) depth -= 1;
    else if (/\s/.test(char) && depth === 0) break;
  }
  return at;
};

/** Text safe to show and search, or undefined for a message that is only a protected payload or a call note. */
export const searchableText = (message: SearchableMessage): { text: string; shielded: Range[] } | undefined => {
  if (message.callEvent || message.media || typeof message.text !== 'string') return undefined;
  const raw = message.text.trimStart();
  if (raw.startsWith('k3ncrypt-')) return undefined;
  const shielded: Range[] = [];
  let text = '';
  let from = 0;
  const clean = cleanLine(message.text);
  for (let at = clean.indexOf(PREFIX); at >= 0; at = clean.indexOf(PREFIX, from)) {
    const end = payloadEnd(clean, at);
    text += clean.slice(from, at);
    const label = clean.startsWith('k3ncrypt-file-', at) ? 'Protected file' : 'Protected message';
    shielded.push([text.length, text.length + label.length]);
    text += label;
    from = end;
  }
  text += clean.slice(from);
  return text ? { text, shielded } : undefined;
};

/** The fold map as a typed array: four bytes a character instead of a boxed number. */
const compact = (folded: FoldedText): FoldedText => ({ text: folded.text, map: Int32Array.from(folded.map) });

const timeOf = (value: Date | string): number => {
  const at = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(at) ? at : 0;
};

export class MessageSearchIndex {
  private rooms = new Map<string, IndexedMessage[]>();

  /** Replaces one chat's messages in the index. */
  setRoom(roomId: string, messages: readonly SearchableMessage[]): void {
    const indexed: IndexedMessage[] = [];
    for (const message of messages) {
      const safe = searchableText(message);
      if (!safe) continue;
      indexed.push({ roomId, id: message.id, sender: message.sender, outgoing: message.type === 'sent', at: timeOf(message.timestamp), text: safe.text, folded: compact(foldWithMap(safe.text)), shielded: safe.shielded });
    }
    this.rooms.set(roomId, indexed);
  }

  hasRoom(roomId: string): boolean { return this.rooms.has(roomId); }
  /** Searchable messages held for one chat. */
  countFor(roomId: string): number { return this.rooms.get(roomId)?.length ?? 0; }
  dropRoom(roomId: string): void { this.rooms.delete(roomId); }
  roomIds(): string[] { return [...this.rooms.keys()]; }
  /** Forget everything (lock, sign-out, another session). */
  clear(): void { this.rooms.clear(); }
  get messageCount(): number { let count = 0; for (const list of this.rooms.values()) count += list.length; return count; }

  /** Newest first. `total` counts every matching message; `hits` holds at most `limit`. */
  search(query: string, options: { limit?: number; rooms?: ReadonlySet<string>; width?: number } = {}): MessageSearchResult {
    const needle = foldText(query);
    if (!needle) return { total: 0, hits: [] };
    const limit = options.limit ?? 50;
    const found: IndexedMessage[] = [];
    const firstRange = new Map<IndexedMessage, Range[]>();
    for (const [roomId, list] of this.rooms) {
      if (options.rooms && !options.rooms.has(roomId)) continue;
      for (const item of list) {
        if (item.folded.text.indexOf(needle) < 0) continue;
        const ranges = matchRanges(item.text, item.folded, needle).filter(([start, end]) => !item.shielded.some(([from, to]) => start < to && end > from));
        if (!ranges.length) continue;
        found.push(item); firstRange.set(item, ranges);
      }
    }
    found.sort((a, b) => b.at - a.at);
    const hits = found.slice(0, limit).map((item) => {
      const snippet = snippetAround(item.text, firstRange.get(item)!, options.width ?? 40);
      return { roomId: item.roomId, messageId: item.id, sender: item.sender, outgoing: item.outgoing, at: item.at, snippet: snippet.text, ranges: snippet.ranges };
    });
    return { total: found.length, hits };
  }
}

export interface NameMatch { ranges: Range[] }
/** Case- and accent-insensitive name match with ranges for highlighting, or undefined. */
export const matchName = (name: string, query: string): NameMatch | undefined => {
  const needle = foldText(query);
  if (!needle) return undefined;
  const clean = cleanLine(name);
  const ranges = matchRanges(clean, foldWithMap(clean), needle, 5);
  return ranges.length ? { ranges } : undefined;
};

export interface SearchPerson { roomId: string; name: string; hasHistory: boolean }
export interface PersonHit { roomId: string; name: string; ranges: Range[] }
export interface GroupedSearch { chats: PersonHit[]; messages: MessageSearchResult; contacts: PersonHit[] }

/** Chats: people you have talked to whose name matches. Contacts: matching people with no messages yet. Messages: text matches. */
export const groupedSearch = (query: string, people: readonly SearchPerson[], index: MessageSearchIndex, limit = 50): GroupedSearch => {
  const chats: PersonHit[] = [];
  const contacts: PersonHit[] = [];
  for (const person of people) {
    const name = cleanLine(person.name);
    const match = matchName(name, query);
    if (!match) continue;
    (person.hasHistory ? chats : contacts).push({ roomId: person.roomId, name, ranges: match.ranges });
  }
  return { chats, messages: index.search(query, { limit, rooms: new Set(people.map((person) => person.roomId)) }), contacts };
};

/** The one index for this tab. Built lazily after unlock; cleared on lock. */
export const sharedSearchIndex = new MessageSearchIndex();
