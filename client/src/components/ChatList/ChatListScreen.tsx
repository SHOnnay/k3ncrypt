import React, { useMemo, useState } from 'react';
import { useChat } from '../../context/ChatContext';
import { Avatar } from '../common/Avatar';
import { U2Icon } from '../common/U2Icon';
import { contactDisplayName } from '../../content/copy';
import { badgeLabel } from '../../product/alerts';
import { classifySidebarConversations } from '../../product/conversationEligibility';
import { clockRowTime, conversationRowPreview, relativeRowTime } from '../../product/chatListRows';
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
  const lower = text.toLocaleLowerCase();
  const target = needle.toLocaleLowerCase();
  const parts: React.ReactNode[] = [];
  let from = 0;
  for (let at = lower.indexOf(target); at !== -1; at = lower.indexOf(target, from)) {
    if (at > from) parts.push(text.slice(from, at));
    parts.push(<mark key={at}>{text.slice(at, at + target.length)}</mark>);
    from = at + target.length;
  }
  parts.push(text.slice(from));
  return <>{parts}</>;
};

/** The phone chat list: logo header, rows (name, last event, time, unread badge, muted bell), search, and the add button. */
export const ChatListScreen: React.FC<ChatListScreenProps> = ({ onOpenConversation, onNewConversation, onOpenSettings }) => {
  const { theme } = useTheme();
  const bugged = theme === 'bugged';
  const { channelHash, messages, conversations, savedConversations = conversations, sessionHealth, protocolMode, unavailableConversations = [], pendingConversation, conversationOpenError, unreadCounts = {}, mutedChats = [], setChatMuted } = useChat();
  const [filter, setFilter] = useState<Filter>('all');
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [muteTarget, setMuteTarget] = useState<string>();
  const groups = useMemo(() => classifySidebarConversations(savedConversations, unavailableConversations), [savedConversations, unavailableConversations]);
  const latest = messages.at(-1);
  const now = new Date();
  const nameOf = (conversation: typeof conversations[number]) => contactDisplayName(conversation.label, conversation.roomId, conversation.remoteDisplayName, conversation.localNickname);
  const unreadTotal = Object.values(unreadCounts).reduce((sum, value) => sum + value, 0);
  const mutedSet = new Set(mutedChats);
  const needle = query.trim().toLocaleLowerCase();
  const rows = groups.chats.filter((conversation) => {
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
          <span className="u2-menu-wrap">
            <button type="button" className="u2-icon-button" aria-label="More options" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((open) => !open)}><U2Icon name="more" size={20} /></button>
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
          const open = channelHash === conversation.roomId;
          const name = nameOf(conversation);
          const preview = conversationRowPreview(conversation, { channelHash, latest, protocolMode, sessionHealth, pendingConversation, conversationOpenError, unavailable: unavailableConversations });
          return <li key={conversation.roomId}>
            <button type="button" className={`u2-row ${unread > 0 ? 'u2-row--unread' : ''}`} onClick={() => onOpenConversation(conversation.roomId)} onContextMenu={(event) => { if (setChatMuted) { event.preventDefault(); setMuteTarget(conversation.roomId); } }}>
              <Avatar label={name} size="medium" />
              <span className="u2-row__copy">
                <span className="u2-row__top">
                  <span className="u2-row__name"><Highlight text={name} query={searching ? query : ''} />{muted && <U2Icon name="notifications" size={13} title="Muted" className="u2-row__muted" />}</span>
                  <time className="u2-row__time">{open ? time(latest?.timestamp) : ''}</time>
                </span>
                <span className="u2-row__bottom">
                  <span className="u2-row__preview">{preview}</span>
                  {unread > 0 && <span className={`u2-badge ${muted ? 'u2-badge--muted' : ''}`} role="status" aria-label={`${unread} unread`}>{badgeLabel(unread)}</span>}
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
      {muteTarget && setChatMuted && <MuteDialog name={nameOf(groups.chats.find((item) => item.roomId === muteTarget) ?? conversations[0])} muted={mutedSet.has(muteTarget)} onCancel={() => setMuteTarget(undefined)} onConfirm={() => { const roomId = muteTarget; setMuteTarget(undefined); void setChatMuted(roomId, !mutedSet.has(roomId)).catch(() => undefined); }} />}
    </main>
  );
};
