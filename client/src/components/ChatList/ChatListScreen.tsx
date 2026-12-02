import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useChat } from '../../context/ChatContext';
import { Avatar } from '../common/Avatar';
import { U2Icon } from '../common/U2Icon';
import { contactDisplayName } from '../../content/copy';
import { badgeLabel } from '../../product/alerts';
import { classifySidebarConversations } from '../../product/conversationEligibility';
import { clockRowTime, conversationRowPreview, relativeRowTime, rowEntry } from '../../product/chatListRows';
import { orderByActivity } from '../../product/chatListSnapshot';
import { RowDelivery } from './RowDelivery';
import { currentMuteChoice, muteStatusLabel } from '../../product/mutedChats';
import { useTheme } from '../../theme/ThemeContext';
import { MuteDialog } from './MuteDialog';
import { useChatSearch } from './useChatSearch';
import { SearchResults, optionId, searchItems, type SearchItem } from './SearchResults';
import { groupedSearch, sharedSearchIndex } from '../../product/messageSearch';
import { requestMessageFocus } from '../../product/messageFocus';
import './ChatListScreen.css';

type Filter = 'all' | 'unread' | 'muted';

interface ChatListScreenProps {
  onOpenConversation: (roomId: string) => void;
  onNewConversation: () => void;
  onOpenSettings: () => void;
}

/** Highlights each case-insensitive match of the query; text stays in escaped React nodes. */
export const Highlight: React.FC<{ text: string; query: string }> = ({ text, query }) => {
  const needle = query.trim();
  if (!needle) return <>{text}</>;
  // Match on the original string (case folding can change lengths, so indices are never mapped between strings).
  const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  const parts: React.ReactNode[] = [];
  let from = 0;
  for (const match of text.matchAll(pattern)) {
    const at = match.index ?? 0;
    if (match[0].length === 0) continue;
    if (at > from) parts.push(text.slice(from, at));
    parts.push(<mark key={at}>{match[0]}</mark>);
    from = at + match[0].length;
  }
  parts.push(text.slice(from));
  return <>{parts}</>;
};

/** The phone chat list: logo header, rows (name, last event, time, unread badge, muted bell), search, and the add button. */
export const ChatListScreen: React.FC<ChatListScreenProps> = ({ onOpenConversation, onNewConversation, onOpenSettings }) => {
  const { theme } = useTheme();
  const bugged = theme === 'bugged';
  const { channelHash, messages, conversations, savedConversations = conversations, sessionHealth, protocolMode, unavailableConversations = [], pendingConversation, conversationOpenError, unreadCounts = {}, mutedChats = [], muteTimes = {}, setChatMuted, chatList = {} } = useChat();
  const [filter, setFilter] = useState<Filter>('all');
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);
  useEffect(() => { const timer = window.setTimeout(() => { setDebounced(query); setActiveIndex(-1); }, 120); return () => window.clearTimeout(timer); }, [query]);
  const search = useChatSearch(searching);
  const searchButton = useRef<HTMLButtonElement>(null);
  const refocusSearch = useRef(false);
  useEffect(() => { if (!searching && refocusSearch.current) { refocusSearch.current = false; searchButton.current?.focus(); } }, [searching]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [muteTarget, setMuteTarget] = useState<string>();
  const muteOpener = useRef<HTMLElement | null>(null);
  const menuRef = useRef<HTMLSpanElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  // Bugged more-menu: Escape and a click outside close it; arrow keys move between items.
  useEffect(() => {
    if (!menuOpen) return undefined;
    const items = () => Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    items()[0]?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setMenuOpen(false); menuButton.current?.focus(); return; }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      const list = items(); const at = list.indexOf(document.activeElement as HTMLElement);
      list[(at + (event.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length]?.focus();
    };
    const onPointer = (event: MouseEvent) => { if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false); };
    document.addEventListener('keydown', onKey); document.addEventListener('mousedown', onPointer);
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('mousedown', onPointer); };
  }, [menuOpen]);
  const groups = useMemo(() => classifySidebarConversations(savedConversations, unavailableConversations), [savedConversations, unavailableConversations]);
  const latest = messages.at(-1);
  // Most recent activity first (saved last events, or the open chat's newest message).
  const ordered = orderByActivity(groups.chats, Object.fromEntries(groups.chats.flatMap((item) => { const entry = rowEntry(item.roomId, { channelHash, latest, chatList }); return entry ? [[item.roomId, entry]] : []; })));
  const now = new Date();
  const nameOf = (conversation: typeof conversations[number]) => contactDisplayName(conversation.label, conversation.roomId, conversation.remoteDisplayName, conversation.localNickname);
  const unreadTotal = Object.values(unreadCounts).reduce((sum, value) => sum + value, 0);
  const mutedSet = new Set(mutedChats);
  const rows = ordered.filter((conversation) => {
    const unread = unreadCounts[conversation.roomId] ?? 0;
    if (filter === 'unread' && unread === 0) return false;
    if (filter === 'muted' && !mutedSet.has(conversation.roomId)) return false;
    return true;
  });
  // Search: names and message text, on this device only (in-memory index of local history; cleared on lock).
  const results = useMemo(() => {
    if (!searching || !debounced.trim()) return undefined;
    const people = groups.chats.map((conversation) => ({ roomId: conversation.roomId, name: nameOf(conversation),
      hasHistory: !!chatList[conversation.roomId] || sharedSearchIndex.countFor(conversation.roomId) > 0 || (conversation.roomId === channelHash && messages.length > 0) }));
    return groupedSearch(debounced, people, sharedSearchIndex);
  // search.version changes when the index does.
  }, [searching, debounced, groups.chats, chatList, channelHash, messages.length, search.version]);
  useEffect(() => { setActiveIndex(-1); }, [results]);
  const time = (date?: Date) => bugged ? clockRowTime(date, now) : relativeRowTime(date, now);
  const hitTime = (at: number) => { const date = new Date(at); return bugged || date.toDateString() !== now.toDateString() ? clockRowTime(date, now) : new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(date); };
  const nameFor = (roomId: string) => { const item = groups.chats.find((conversation) => conversation.roomId === roomId); return item ? nameOf(item) : 'Contact'; };
  const items = results ? searchItems(results, nameFor, (roomId) => rowEntry(roomId, { channelHash, latest, chatList })?.preview ?? 'No messages yet', hitTime) : undefined;
  const flat: SearchItem[] = items ? [...items.chats, ...items.messages, ...items.contacts] : [];
  const closeSearch = () => { refocusSearch.current = true; setSearching(false); setQuery(''); setDebounced(''); setActiveIndex(-1); };
  const activate = (item: SearchItem) => {
    if (item.kind === 'message') requestMessageFocus(item.roomId, item.messageId);
    onOpenConversation(item.roomId);
  };
  const onSearchKey = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') { event.preventDefault(); if (query) { setQuery(''); setDebounced(''); setActiveIndex(-1); } else closeSearch(); return; }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!flat.length) return;
      event.preventDefault();
      const next = event.key === 'ArrowDown' ? (activeIndex + 1) % flat.length : (activeIndex <= 0 ? flat.length - 1 : activeIndex - 1);
      setActiveIndex(next);
      document.getElementById(optionId(next))?.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (event.key === 'Enter' && flat.length) { event.preventDefault(); activate(flat[Math.max(0, activeIndex)]); }
  };

  return (
    <main className="u2-chats" aria-label="Chats">
      <header className="u2-header">
        <span className="u2-brand-tile" aria-hidden="true"><img src="/branding/k3ncrypt-cluster-white.svg" alt="" /></span>
        <h1 className="u2-title">{searching ? 'Chats' : <>{bugged ? 'k3ncrypt' : 'K3ncrypt'}<span className="u2-cursor" aria-hidden="true" /></>}</h1>
        {!searching && bugged && <>
          <button type="button" className="u2-icon-button" ref={searchButton} aria-label="Search chats" onClick={() => setSearching(true)}><U2Icon name="search" size={20} /></button>
          <span className="u2-menu-wrap" ref={menuRef}>
            <button type="button" ref={menuButton} className="u2-icon-button" aria-label="More options" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((open) => !open)}><U2Icon name="more" size={20} /></button>
            {menuOpen && <div className="u2-menu" role="menu">
              <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onNewConversation(); }}>New conversation</button>
              <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onOpenSettings(); }}>Settings</button>
            </div>}
          </span>
        </>}
        {!searching && !bugged && <button type="button" className="u2-icon-button" ref={searchButton} aria-label="Search chats" onClick={() => setSearching(true)}><U2Icon name="search" size={20} /></button>}
      </header>
      {searching && <div className="u2-searchbar" role="search">
        <button type="button" className="u2-icon-button u2-icon-button--plain" aria-label="Close search" onClick={closeSearch}><U2Icon name="back" size={18} /></button>
        <span className="u2-searchbar__prompt" aria-hidden="true">&gt;</span>
        <input autoFocus value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={onSearchKey} placeholder={bugged ? 'grep_' : 'Search names and messages'} aria-label="Search names and messages"
          role="combobox" aria-expanded={!!items} aria-controls="u2-search-results" aria-autocomplete="list" aria-activedescendant={activeIndex >= 0 && activeIndex < flat.length ? optionId(activeIndex) : undefined} autoComplete="off" spellCheck={false} enterKeyHint="search" />
        {query && <button type="button" className="u2-icon-button u2-icon-button--plain" aria-label="Clear search" onClick={() => { setQuery(''); setDebounced(''); setActiveIndex(-1); }}><U2Icon name="close" size={16} /></button>}
      </div>}
      {bugged && !searching && <div className="u2-chips" role="group" aria-label="Filter chats">
        <button type="button" className={filter === 'all' ? 'selected' : ''} aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>all</button>
        <button type="button" className={filter === 'unread' ? 'selected' : ''} aria-pressed={filter === 'unread'} onClick={() => setFilter('unread')}>unread{unreadTotal > 0 ? ` ${unreadTotal}` : ''}</button>
        <button type="button" className={filter === 'muted' ? 'selected' : ''} aria-pressed={filter === 'muted'} onClick={() => setFilter('muted')}>muted</button>
      </div>}
      {searching && <SearchResults query={debounced} groups={items ?? { chats: [], messages: [], contacts: [] }} messageTotal={results?.messages.total ?? 0} loading={search.loading} activeIndex={activeIndex} onActivate={activate} onHover={setActiveIndex} />}
      {!searching && <ul className="u2-rows">
        {rows.map((conversation) => {
          const unread = unreadCounts[conversation.roomId] ?? 0;
          const muted = mutedSet.has(conversation.roomId);
          const name = nameOf(conversation);
          const preview = conversationRowPreview(conversation, { channelHash, latest, protocolMode, sessionHealth, pendingConversation, conversationOpenError, unavailable: unavailableConversations, chatList });
          const entry = rowEntry(conversation.roomId, { channelHash, latest, chatList });
          const showsEvent = !!entry?.preview && preview === entry.preview;
          return <li key={conversation.roomId}>
            <button type="button" className={`u2-row ${unread > 0 ? 'u2-row--unread' : ''}`} onClick={() => onOpenConversation(conversation.roomId)} onContextMenu={(event) => { if (setChatMuted) { event.preventDefault(); muteOpener.current = event.currentTarget; setMuteTarget(conversation.roomId); } }}>
              <Avatar label={name} size="medium" />
              <span className="u2-row__copy">
                <span className="u2-row__top">
                  <span className="u2-row__name">{name}{muted && <U2Icon name="notifications" size={13} title="Muted" className="u2-row__muted" />}</span>
                  <time className="u2-row__time" dateTime={entry ? new Date(entry.at).toISOString() : undefined}>{entry ? time(new Date(entry.at)) : ''}</time>
                </span>
                <span className="u2-row__bottom">
                  <span className="u2-row__preview">{showsEvent && <RowDelivery entry={entry} />}<bdi>{preview}</bdi></span>
                  {unread > 0 && <span className={`u2-badge ${muted ? 'u2-badge--muted' : ''}`}><span aria-hidden="true">{badgeLabel(unread)}</span><span className="u2-sr">{unread} unread</span></span>}
                </span>
              </span>
            </button>
          </li>;
        })}
      </ul>}
      {!searching && rows.length === 0 && <p className="u2-empty" role="status">{filter === 'unread' ? 'Nothing unread.' : filter === 'muted' ? 'No muted chats.' : 'No chats yet. Invite someone to start.'}</p>}
      {!bugged && !searching && <button type="button" className="u2-fab" aria-label="New conversation" onClick={onNewConversation}><U2Icon name="add" size={22} /></button>}
      {muteTarget && setChatMuted && (() => {
        const target = groups.chats.find((item) => item.roomId === muteTarget);
        if (!target) return null;
        return <MuteDialog name={nameOf(target)} mutedStatus={muteStatusLabel(muteTimes[muteTarget], now.getTime()) ?? (mutedSet.has(muteTarget) ? 'Muted' : undefined)} current={currentMuteChoice(muteTimes[muteTarget], mutedSet.has(muteTarget))} returnFocusTo={muteOpener.current} onCancel={() => setMuteTarget(undefined)} onChoose={(choice) => { const roomId = muteTarget; setMuteTarget(undefined); void setChatMuted(roomId, choice).catch(() => undefined); }} />;
      })()}
    </main>
  );
};
