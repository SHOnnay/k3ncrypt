import { badgeLabel } from '../../product/alerts';
import { contactsCopy } from '../../content/checkCopy';
import React, { useRef, useState } from 'react';
import { useChat } from '../../context/ChatContext';
import { LockIcon, PlusIcon } from '../common/icons';
import { ApprovedIcon } from '../common/ApprovedIcon';
import { U2Icon } from '../common/U2Icon';
import { Avatar } from '../common/Avatar';
import { contactDisplayName, copy } from '../../content/copy';
import { classifySidebarConversations, plainConversationState } from '../../product/conversationEligibility';
import { conversationRowPreview, relativeRowTime, rowEntry } from '../../product/chatListRows';
import { orderByActivity } from '../../product/chatListSnapshot';
import { currentMuteChoice, muteStatusLabel } from '../../product/mutedChats';
import { MuteDialog } from '../ChatList/MuteDialog';
import { RowDelivery } from '../ChatList/RowDelivery';
import { ConversationArchiveButton } from './ConversationArchiveButton';
import './AppShell.css';

/** Chats settle in once per page load. The window outlasts the animation, so re-renders during it don't cancel it. */
const SETTLE_WINDOW_MS = 1_000;
let settleEndsAt: number | undefined;
export const shouldSettleRows = (hasRows: boolean, now: number): boolean => {
  if (!hasRows) return false;
  settleEndsAt ??= now + SETTLE_WINDOW_MS;
  return now < settleEndsAt;
};
export const resetRowSettleForTest = (): void => { settleEndsAt = undefined; };

interface SidebarProps {
  isWelcomeActive: boolean;
  activeSection: 'chats' | 'contacts' | 'calls';
  onNavigate: (section: 'chats' | 'contacts' | 'calls') => void;
  onNewConversation: () => void;
  onOpenConversation: (roomId?: string) => void;
  onOpenSettings: () => void;
  settingsOpen?: boolean;
}

/** Clock time today, then the weekday or a short date. */
const formatSidebarTime = (date: Date | undefined, now: Date): string => {
  if (!date) return '';
  if (date.toDateString() !== now.toDateString()) return relativeRowTime(date, now);
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(date);
};

export const Sidebar: React.FC<SidebarProps> = ({ isWelcomeActive, activeSection, onNavigate, onNewConversation, onOpenConversation, onOpenSettings, settingsOpen = false }) => {
  const { channelHash, messages, conversations, savedConversations = conversations, sessionHealth, profileDisplayName, protocolMode, unavailableConversations = [], pendingConversation, conversationOpenError, accountState, unreadCounts = {}, mutedChats = [], muteTimes = {}, setChatMuted, chatList = {}, notificationOffer, answerNotificationOffer, pendingRemovals = 0, lockNow } = useChat();
  // Item 4: nothing about contacts while locked. accountState becomes 'ready' only after vault.unlock()
  // succeeds (openModernVault), so names can appear during the rest of "Unlocking…" but never before.
  const [muteTarget, setMuteTarget] = useState<string>();
  const muteOpener = useRef<HTMLElement | null>(null);
  if (accountState === 'locked' || accountState === 'checking') return <LockedSidebar />;
  const latest = messages.at(-1);
  const now = new Date();
  const groups = classifySidebarConversations(savedConversations, unavailableConversations);
  const chats = orderByActivity(groups.chats, Object.fromEntries(groups.chats.flatMap((item) => { const entry = rowEntry(item.roomId, { channelHash, latest, chatList }); return entry ? [[item.roomId, entry]] : []; })));
  const settleRows = shouldSettleRows(groups.chats.length > 0, Date.now());
  const displayName = (conversation: typeof conversations[number]) => contactDisplayName(conversation.label, conversation.roomId, conversation.remoteDisplayName, conversation.localNickname);

  return (
    <aside className="sidebar" aria-label="K3ncrypt navigation">
      <div className="brand-row">
        <div className="brand-mark" aria-hidden="true"><img src="/branding/k3ncrypt-cluster-white.svg" alt="" /></div>
        <div>
          <strong>K3ncrypt</strong>
          <span>Your private space</span>
        </div>
      </div>

      <button className="new-conversation" type="button" onClick={onNewConversation}>
        <PlusIcon size={17} />
        New conversation
      </button>

      <nav className="primary-navigation" aria-label="Main navigation">
        <button type="button" className={activeSection === 'chats' ? 'active' : ''} onClick={() => onNavigate('chats')} aria-current={activeSection === 'chats' ? 'page' : undefined}><U2Icon name="chats" size={20} /><span>Chats</span></button>
        <button type="button" className={activeSection === 'contacts' ? 'active' : ''} onClick={() => onNavigate('contacts')} aria-current={activeSection === 'contacts' ? 'page' : undefined}><U2Icon name="contacts" size={20} /><span>Contacts</span></button>
        <button type="button" className={activeSection === 'calls' ? 'active' : ''} onClick={() => onNavigate('calls')} aria-current={activeSection === 'calls' ? 'page' : undefined}><U2Icon name="calls" size={20} /><span>Calls</span></button>
        <button type="button" className={settingsOpen ? 'active' : ''} onClick={onOpenSettings} aria-current={settingsOpen ? 'page' : undefined}><U2Icon name="settings" size={20} /><span>Settings</span></button>
      </nav>

      <div className="conversation-section">
        <section aria-labelledby="sidebar-chats-heading">
        <p className="section-label" id="sidebar-chats-heading">Conversations</p>
        {chats.map((conversation, rowIndex) => {
          const entry = rowEntry(conversation.roomId, { channelHash, latest, chatList });
          const preview = conversationRowPreview(conversation, { channelHash, latest, protocolMode, sessionHealth, pendingConversation, conversationOpenError, unavailable: unavailableConversations, chatList });
          const isActive = !isWelcomeActive && channelHash === conversation.roomId;
          const unread = unreadCounts[conversation.roomId] ?? 0;
          const muted = mutedChats.includes(conversation.roomId);
          return (
          <div key={conversation.roomId} className="conversation-row-wrap">
          <button className={`conversation-row ${isActive ? 'active' : ''} ${settleRows ? 'conversation-row--settle' : ''}`} style={settleRows ? { '--row-index': rowIndex } as React.CSSProperties : undefined} type="button" aria-current={isActive ? 'true' : undefined} aria-busy={pendingConversation?.roomId === conversation.roomId ? true : undefined} onClick={() => onOpenConversation(conversation.roomId)}>
            <Avatar label={displayName(conversation)} size="medium" />
            <span className="conversation-copy">
              <span className="conversation-name-row"><span className="conversation-name">{displayName(conversation)}</span><time dateTime={entry ? new Date(entry.at).toISOString() : undefined}>{entry ? formatSidebarTime(new Date(entry.at), now) : ''}</time>{unread > 0 && <span className={`conversation-badge ${muted ? 'conversation-badge--muted' : ''}`} role="status" aria-label={`${unread} unread`}>{badgeLabel(unread)}</span>}</span>
              <span className="conversation-preview">{entry?.preview && preview === entry.preview && <RowDelivery entry={entry} />}<bdi>{preview}</bdi></span>
            </span>
          </button>
          {setChatMuted && <button type="button" className={`conversation-mute ${muted ? 'conversation-mute--on' : ''}`} aria-pressed={muted} aria-label={`${muted ? 'Unmute' : 'Mute'} ${displayName(conversation)}`} aria-haspopup="dialog" title={muted ? muteStatusLabel(muteTimes[conversation.roomId], now.getTime()) ?? 'Muted' : 'Silence message sounds and notifications; calls still ring'} onClick={(event) => { muteOpener.current = event.currentTarget; setMuteTarget(conversation.roomId); }}>{muted ? 'Muted' : 'Mute'}</button>}
          </div>
        ); })}
        {groups.chats.length === 0 && (
          <div className="conversation-placeholder"><strong>{contactsCopy.chatsEmptyTitle}</strong><span>{copy.contactsEmpty.description}</span></div>
        )}
        </section>
        {/* Own pending invitations are shown only on the Invite someone screen (Bug A). */}
        {groups.unavailable.length > 0 && <section className="sidebar-record-group" aria-labelledby="sidebar-unavailable-heading">
          <p className="section-label" id="sidebar-unavailable-heading">Needs attention</p>
          <ul className="unavailable-list">{groups.unavailable.map((item, index) => {
            const saved = item.roomId ? savedConversations.find(conversation => conversation.roomId === item.roomId) : undefined;
            return <li key={`${item.roomId ?? 'entry'}-${index}`}>
              {saved ? <button className="unavailable-conversation-action" type="button" onClick={() => onOpenConversation(saved.roomId)}><strong>{item.label}</strong><span className="conversation-preview">{plainConversationState(item)}</span></button>
                : <><strong>{item.label}</strong><span className="conversation-preview">{plainConversationState(item)}</span></>}
              {saved && item.code !== 'CONVERSATION_RECORD_INVALID' && item.code !== 'CONVERSATION_LOCAL_RECORD_INVALID' && <ConversationArchiveButton roomId={saved.roomId} name={item.label} verb="Remove" className="invitation-local-action" />}
            </li>;
          })}</ul>
        </section>}
        {pendingRemovals > 0 && <p className="conversation-preview" role="status" data-testid="removal-pending">Removed. Finishing on the server…</p>}
        {groups.archived.length > 0 && <button className="invitation-local-action" type="button" onClick={() => onNavigate('contacts')}>Archived conversations ({groups.archived.length}) — manage in Contacts</button>}
      </div>

      {muteTarget && setChatMuted && (() => {
        const target = groups.chats.find((item) => item.roomId === muteTarget);
        if (!target) return null;
        return <MuteDialog name={displayName(target)} mutedStatus={muteStatusLabel(muteTimes[muteTarget], now.getTime()) ?? (mutedChats.includes(muteTarget) ? 'Muted' : undefined)} current={currentMuteChoice(muteTimes[muteTarget], mutedChats.includes(muteTarget))} returnFocusTo={muteOpener.current}
          onCancel={() => setMuteTarget(undefined)} onChoose={(choice) => { const roomId = muteTarget; setMuteTarget(undefined); void setChatMuted(roomId, choice).catch(() => undefined); }} />;
      })()}
      {notificationOffer && answerNotificationOffer && <div className="notification-offer" role="region" aria-label="Notifications">
        <span>Get a heads-up when a message arrives while this tab is in the background. It never shows what the message says unless you turn previews on in Settings.</span>
        <span className="notification-offer-actions">
          <button type="button" onClick={() => { void answerNotificationOffer(true); }}>Turn on</button>
          <button type="button" onClick={() => { void answerNotificationOffer(false); }}>Not now</button>
        </span>
      </div>}

      <div className="sidebar-profile">
        <Avatar label={profileDisplayName} size="small" />
        <span><strong>{profileDisplayName}</strong><small>Your profile · this device</small></span>
        {lockNow && <button className="sidebar-settings" type="button" onClick={() => { void lockNow(); }} aria-label="Lock now" title="Locks every open tab; a call in another tab ends."><LockIcon size={17} /></button>}
        <button className="sidebar-settings" type="button" onClick={onOpenSettings} aria-label="Open settings"><ApprovedIcon name="settings" size={17} /></button>
      </div>
    </aside>
  );
};

const LockedSidebar: React.FC = () => (
  <aside className="sidebar sidebar--locked" aria-label="K3ncrypt navigation">
    <div className="brand-row">
      <div className="brand-mark" aria-hidden="true"><img src="/branding/k3ncrypt-cluster-white.svg" alt="" /></div>
      <div><strong>K3ncrypt</strong><span>Your private space</span></div>
    </div>
    <button className="new-conversation" type="button" disabled><PlusIcon size={17} />New conversation</button>
    <nav className="primary-navigation" aria-label="Main navigation">
      <button type="button" disabled><U2Icon name="chats" size={20} /><span>Chats</span></button>
      <button type="button" disabled><U2Icon name="contacts" size={20} /><span>Contacts</span></button>
      <button type="button" disabled><U2Icon name="calls" size={20} /><span>Calls</span></button>
      <button type="button" disabled><U2Icon name="settings" size={20} /><span>Settings</span></button>
    </nav>
    <div className="conversation-section">
      <div className="conversation-placeholder" role="status"><strong>{contactsCopy.lockedTitle}</strong><span>{contactsCopy.lockedHelp}</span></div>
    </div>
  </aside>
);
