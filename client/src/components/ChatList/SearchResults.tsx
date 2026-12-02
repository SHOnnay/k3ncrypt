import React from 'react';
import { Avatar } from '../common/Avatar';
import type { GroupedSearch } from '../../product/messageSearch';
import type { Range } from '../../product/searchText';

/** Marks the given ranges; everything stays text in React nodes. */
export const Ranges: React.FC<{ text: string; ranges: readonly Range[] }> = ({ text, ranges }) => {
  const parts: React.ReactNode[] = [];
  let from = 0;
  for (const [start, end] of ranges) {
    if (start < from || end <= start) continue;
    if (start > from) parts.push(text.slice(from, start));
    parts.push(<mark key={start}>{text.slice(start, end)}</mark>);
    from = end;
  }
  parts.push(text.slice(from));
  return <>{parts}</>;
};

export type SearchItem =
  | { kind: 'chat' | 'contact'; roomId: string; name: string; ranges: readonly Range[]; caption: string }
  | { kind: 'message'; roomId: string; messageId: string; name: string; outgoing: boolean; snippet: string; ranges: readonly Range[]; time: string; dateTime: string };

/** Flat list in screen order (Chats, Messages, Contacts) for arrow-key movement. */
export const searchItems = (result: GroupedSearch, nameOf: (roomId: string) => string, captionOf: (roomId: string) => string, timeOf: (at: number) => string): { chats: SearchItem[]; messages: SearchItem[]; contacts: SearchItem[] } => ({
  chats: result.chats.map((hit) => ({ kind: 'chat' as const, roomId: hit.roomId, name: hit.name, ranges: hit.ranges, caption: captionOf(hit.roomId) })),
  messages: result.messages.hits.map((hit) => ({ kind: 'message' as const, roomId: hit.roomId, messageId: hit.messageId, name: nameOf(hit.roomId), outgoing: hit.outgoing, snippet: hit.snippet, ranges: hit.ranges, time: timeOf(hit.at), dateTime: new Date(hit.at).toISOString() })),
  contacts: result.contacts.map((hit) => ({ kind: 'contact' as const, roomId: hit.roomId, name: hit.name, ranges: hit.ranges, caption: captionOf(hit.roomId) })),
});

export const optionId = (index: number): string => `u2-search-option-${index}`;

interface SearchResultsProps {
  query: string;
  groups: { chats: SearchItem[]; messages: SearchItem[]; contacts: SearchItem[] };
  messageTotal: number;
  loading: boolean;
  activeIndex: number;
  onActivate: (item: SearchItem) => void;
  onHover: (index: number) => void;
}

/** Search results: Chats (names), Messages (text around the match), Contacts (no messages yet). */
export const SearchResults: React.FC<SearchResultsProps> = ({ query, groups, messageTotal, loading, activeIndex, onActivate, onHover }) => {
  const trimmed = query.trim();
  if (!trimmed) return <p className="u2-search-hint">Search names and messages. It runs on this device only; nothing you type is sent or saved.</p>;
  const sections: Array<[key: 'chats' | 'messages' | 'contacts', title: string, items: SearchItem[], count: number]> = [
    ['chats', 'Chats', groups.chats, groups.chats.length],
    ['messages', 'Messages', groups.messages, messageTotal],
    ['contacts', 'Contacts', groups.contacts, groups.contacts.length],
  ];
  const total = groups.chats.length + messageTotal + groups.contacts.length;
  const shown = groups.chats.length + groups.messages.length + groups.contacts.length;
  let index = -1;
  // Only options and their groups live inside the listbox; counts are in each group's name, notes sit outside.
  return <div className="u2-search-results">
    {shown > 0 && <div id="u2-search-results" role="listbox" aria-label="Search results">
      {sections.map(([key, title, items, count]) => {
        if (items.length === 0) return null;
        return <div key={key} role="group" aria-label={`${title}, ${count} ${count === 1 ? 'result' : 'results'}`} className={`u2-search-group u2-search-group--${key}`}>
          <div className="u2-search-group__title" aria-hidden="true"><span>{title}</span><span className="u2-search-group__count">{count}</span></div>
          {items.map((item) => {
            index += 1;
            const at = index;
            const common = { id: optionId(at), role: 'option', 'aria-selected': activeIndex === at, className: `u2-hit u2-hit--${item.kind}${activeIndex === at ? ' u2-hit--active' : ''}`, onClick: () => onActivate(item), onMouseMove: () => { if (activeIndex !== at) onHover(at); } } as const;
            if (item.kind === 'message') return <div key={`${item.roomId}:${item.messageId}`} {...common}>
              <Avatar label={item.name} size="small" />
              <span className="u2-hit__body">
                <span className="u2-hit__top"><span className="u2-hit__name"><bdi>{item.name}</bdi></span><span className="u2-hit__sep" aria-hidden="true"> · </span><time className="u2-hit__time" dateTime={item.dateTime}>{item.time}</time></span>
                <span className="u2-hit__sep" aria-hidden="true"> · </span>
                <span className="u2-hit__snippet">{item.outgoing && <span className="u2-hit__you">You: </span>}<bdi><Ranges text={item.snippet} ranges={item.ranges} /></bdi></span>
              </span>
            </div>;
            return <div key={`${item.kind}:${item.roomId}`} {...common}>
              <Avatar label={item.name} size="medium" />
              <span className="u2-hit__body">
                <span className="u2-hit__name"><bdi><Ranges text={item.name} ranges={item.ranges} /></bdi></span>
                <span className="u2-hit__caption">{item.caption}</span>
              </span>
            </div>;
          })}
        </div>;
      })}
    </div>}
    {messageTotal > groups.messages.length && <p className="u2-search-more">Showing the newest {groups.messages.length} of {messageTotal} messages. Keep typing to narrow it down.</p>}
    {loading && <p className="u2-search-status" role="status">Searching messages on this device…</p>}
    {total === 0 && !loading && <p className="u2-search-none" role="status">No chats, messages or contacts match ‘{trimmed}’.</p>}
  </div>;
};
