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
  const needle = query.trim().toLocaleLowerCase();
  const rows = ordered.filter((conversation) => {
    const unread = unreadCounts[conversation.roomId] ?? 0;
    if (!searching && filter === 'unread' && unread === 0) return false;
    if (!searching && filter === 'muted' && !mutedSet.has(conversation.roomId)) return false;
    return !searching || !needle || nameOf(conversation).toLocaleLowerCase().includes(needle);
  });
  // Messages are only held for the open chat, so message search covers that chat; it never reads other chats.
  const openConversation = groups.chats.find((conversation) => conversation.roomId === channelHash);
  const messageHits = searching && needle && openConversation ? messages.filter((message) => message.text.toLocaleLowerCase().includes(needle)).slice(-20).reverse() : [];
  const time = (date?: Date) => bugged ? clockRowTime(date, now) : relativeRowTime(date, now);

  return (
    <main className="u2-chats" aria-label="Chats">
      <header className="u2-header">
        <span className="u2-brand-tile" aria-hidden="true"><img src="/branding/k3ncrypt-cluster-white.svg" alt="" /></span>
        <h1 className="u2-title">{searching ? 'Chats' : <>{bugged ? 'k3ncrypt' : 'K3ncrypt'}<span className="u2-cursor" aria-hidden="true" /></>}</h1>
        {!searching && bugged && <>
          <button type="button" className="u2-icon-button" aria-label="Search chats" onClick={() => setSearching(true)}><U2Icon name="search" size={20} /></button>
          <span className="u2-menu-wrap" ref={menuRef}>
            <button type="button" ref={menuButton} className="u2-icon-button" aria-label="More options" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((open) => !open)}><U2Icon name="more" size={20} /></button>
            {menuOpen && <div className="u2-menu" role="menu">
              <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onNewConversation(); }}>New conversation</button>
              <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onOpenSettings(); }}>Settings</button>
            </div>}
          </span>
        </>}
        {!searching && !bugged && <button type="button" className="u2-icon-button" aria-label="Search chats" onClick={() => setSearching(true)}><U2Icon name="search" size={20} /></button>}
      </header>
      {searching && <div className="u2-searchbar" role="search">
        <button type="button" className="u2-icon-button u2-icon-button--plain" aria-label="Close search" onClick={() => { setSearching(false); setQuery(''); }}><U2Icon name="back" size={18} /></button>
        <input autoFocus value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search names and messages" aria-label="Search names and messages" />
        {query && <button type="button" className="u2-icon-button u2-icon-button--plain" aria-label="Clear search" onClick={() => setQuery('')}><U2Icon name="close" size={16} /></button>}
      </div>}
      {bugged && !searching && <div className="u2-chips" role="group" aria-label="Filter chats">
        <button type="button" className={filter === 'all' ? 'selected' : ''} aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>all</button>
        <button type="button" className={filter === 'unread' ? 'selected' : ''} aria-pressed={filter === 'unread'} onClick={() => setFilter('unread')}>unread{unreadTotal > 0 ? ` ${unreadTotal}` : ''}</button>
        <button type="button" className={filter === 'muted' ? 'selected' : ''} aria-pressed={filter === 'muted'} onClick={() => setFilter('muted')}>muted</button>
      </div>}
      <ul className="u2-rows">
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
                  <span className="u2-row__name"><Highlight text={name} query={searching ? query : ''} />{muted && <U2Icon name="notifications" size={13} title="Muted" className="u2-row__muted" />}</span>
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
      </ul>
      {messageHits.length > 0 && <section className="u2-hits" aria-label="Messages">
        <h2>Messages</h2>
        <ul>{messageHits.map((message) => <li key={message.id}><button type="button" onClick={() => onOpenConversation(openConversation!.roomId)}><strong>{nameOf(openConversation!)}</strong><span><Highlight text={message.text} query={query} /></span></button></li>)}</ul>
      </section>}
      {rows.length === 0 && messageHits.length === 0 && <p className="u2-empty" role="status">{searching ? 'No matches.' : filter === 'unread' ? 'Nothing unread.' : filter === 'muted' ? 'No muted chats.' : 'No chats yet. Invite someone to start.'}</p>}
      {!bugged && !searching && <button type="button" className="u2-fab" aria-label="New conversation" onClick={onNewConversation}><U2Icon name="add" size={22} /></button>}
      {muteTarget && setChatMuted && (() => {
        const target = groups.chats.find((item) => item.roomId === muteTarget);
        if (!target) return null;
        return <MuteDialog name={nameOf(target)} mutedStatus={muteStatusLabel(muteTimes[muteTarget], now.getTime()) ?? (mutedSet.has(muteTarget) ? 'Muted' : undefined)} current={currentMuteChoice(muteTimes[muteTarget], mutedSet.has(muteTarget))} returnFocusTo={muteOpener.current} onCancel={() => setMuteTarget(undefined)} onChoose={(choice) => { const roomId = muteTarget; setMuteTarget(undefined); void setChatMuted(roomId, choice).catch(() => undefined); }} />;
      })()}
    </main>
  );
};
