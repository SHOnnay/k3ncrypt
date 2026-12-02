import { callRowSummary } from '../../product/callHistory';
import { CallOutcome } from '../ChatContainer/CallOutcome';
import React, { useEffect, useState } from 'react';
import { useChat } from '../../context/ChatContext';
import { Avatar } from '../common/Avatar';
import { Button } from '../common/Button';
import { PhoneIcon, VideoIcon } from '../common/icons';
import { U2Icon } from '../common/U2Icon';
import { contactDisplayName } from '../../content/copy';
import { callLaunchBlockMessage, callStartFailureMessage, getCallLaunchBlockReason } from '../../calls/callLaunchReadiness';
import { ContactsScreen, type InviteEntry } from '../Contacts/ContactsScreen';
import './WorkspaceSection.css';

interface WorkspaceSectionProps {
  section: 'contacts' | 'calls';
  onOpenConversation: (roomId: string) => void;
  onNewConversation: () => void;
  /** Contacts' Invite someone / Scan QR / Paste invite link. */
  onInvite?: (entry: InviteEntry) => void;
  /** A changed security number: open the check flow for that contact. */
  onCheckContact?: (roomId: string) => void;
}

/** Today: the time. Earlier: the date. */
const callTimeLabel = (when: Date): string => when.toDateString() === new Date().toDateString()
  ? when.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  : when.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

export const WorkspaceSection: React.FC<WorkspaceSectionProps> = ({ section, onOpenConversation, onNewConversation, onInvite, onCheckContact }) => {
  const [callMessage, setCallMessage] = useState('');
  const [startingCall, setStartingCall] = useState<'audio' | 'video'>();
  const [callFilter, setCallFilter] = useState<'all' | 'missed'>('all');
  const { conversations, channelHash, isConnected, sessionHealth, protocolMode, contactIdentity, startCall, startVideoCall, callActive, callHistory = [], refreshCallHistory } = useChat();
  const active = conversations.find((conversation) => conversation.roomId === channelHash)
    ?? (protocolMode === 'legacy' && channelHash ? { roomId: channelHash, label: 'Private conversation', remoteDisplayName: undefined, localNickname: undefined } : undefined);
  const activeContactVerified = Boolean(active && active.roomId === channelHash && contactIdentity?.verification === 'verified' && contactIdentity.changeStatus === 'unchanged');
  const callLaunchBlockReason = getCallLaunchBlockReason({
    hasConversation: Boolean(active && active.roomId === channelHash),
    protocolMode,
    connected: isConnected,
    sessionHealth,
    verification: contactIdentity?.verification,
    changeStatus: contactIdentity?.changeStatus,
    callInProgress: callActive || startingCall !== undefined,
  });
  const launchCall = async (media: 'audio' | 'video'): Promise<void> => {
    setCallMessage('');
    setStartingCall(media);
    try {
      if (media === 'video') await startVideoCall();
      else await startCall();
      setCallMessage(media === 'video' ? 'Starting video call…' : 'Starting audio call…');
    } catch (error) {
      setCallMessage(callStartFailureMessage(error, media));
    } finally {
      setStartingCall(undefined);
    }
  };
  // UX A8: Calls page history and Call back. Call back opens that chat, then starts the call once it is the
  // active, checked, connected conversation; otherwise the existing plain reason is shown on the launch card.
  const [callBack, setCallBack] = useState<{ roomId: string; mode: 'audio' | 'video' }>();
  useEffect(() => { if (section === 'calls') void refreshCallHistory?.(); }, [section, refreshCallHistory]);
  useEffect(() => {
    if (!callBack) return undefined;
    if (channelHash === callBack.roomId && !callLaunchBlockReason) { setCallBack(undefined); void launchCall(callBack.mode); return undefined; }
    const expiry = setTimeout(() => setCallBack(undefined), 15_000);
    return () => clearTimeout(expiry);
  // launchCall is recreated each render; the trigger is the active room and readiness.
  }, [callBack, channelHash, callLaunchBlockReason]);

  if (section === 'contacts') {
    return <ContactsScreen onOpenConversation={onOpenConversation} onCheckContact={onCheckContact ?? onOpenConversation} onInvite={onInvite ?? (() => onNewConversation())} callMessage={callMessage}
      canCall={(roomId) => roomId === channelHash && active?.roomId === roomId && !callLaunchBlockReason}
      onCall={(roomId) => { if (roomId === channelHash && !callLaunchBlockReason) void launchCall('audio'); }} />;
  }

  return <main className="workspace-page">
    <header className="workspace-page__header"><span className="u2-brand-tile" aria-hidden="true"><img src="/branding/k3ncrypt-cluster-white.svg" alt="" /></span><div><span className="eyebrow">Private communication</span><h1>Calls</h1><p>Start a voice or video call from a trusted, connected conversation.</p></div></header>
    {active ? <section className="call-launch-card">
      <div className="call-launch-card__person"><Avatar label={contactDisplayName(active.label, active.roomId, active.remoteDisplayName, active.localNickname)} size="large" /><div><strong>{contactDisplayName(active.label, active.roomId, active.remoteDisplayName, active.localNickname)}</strong><small>{activeContactVerified ? 'Checked contact · encrypted chat' : contactIdentity?.changeStatus === 'changed-pending-review' ? 'Security number changed · check again' : contactIdentity ? 'Not checked yet' : 'Not available yet'}</small></div></div>
      <div className="call-launch-card__actions"><Button variant="secondary" disabled={Boolean(callLaunchBlockReason)} onClick={() => void launchCall('audio')} aria-label="Start audio call"><PhoneIcon size={18} /> Voice call</Button><Button variant="primary" disabled={Boolean(callLaunchBlockReason)} onClick={() => void launchCall('video')} aria-label="Start video call"><VideoIcon size={18} /> Video call</Button></div>
      {callLaunchBlockReason && <p className="workspace-call-readiness" role="status">{callLaunchBlockMessage(callLaunchBlockReason)}</p>}
      {callMessage && <p className="workspace-feedback" role="status">{callMessage}</p>}
      <CallOutcome roomId={active.roomId} />
    </section> : <div className="workspace-empty"><span className="workspace-empty__mark"><img src="/branding/k3ncrypt-cluster-white.svg" alt="" /></span><h2>No active conversation</h2><p>Open a checked contact’s chat to start a call.</p></div>}
    <section className="call-history" aria-labelledby="call-history-heading">
      <h2 id="call-history-heading">Recent calls</h2>
      <div className="call-history__filters" role="group" aria-label="Filter calls">
        <button type="button" className={callFilter === 'all' ? 'selected' : ''} aria-pressed={callFilter === 'all'} onClick={() => setCallFilter('all')}>All</button>
        <button type="button" className={callFilter === 'missed' ? 'selected' : ''} aria-pressed={callFilter === 'missed'} onClick={() => setCallFilter('missed')}>Missed</button>
      </div>
      {callHistory.length === 0 ? <p className="call-history__empty">No calls yet. Calls you make or receive appear here.</p> : callFilter === 'missed' && !callHistory.some((entry) => entry.event.outcome === 'missed') ? <p className="call-history__empty">No missed calls.</p> : <ul className="call-history__list">{callHistory.filter((entry) => callFilter === 'all' || entry.event.outcome === 'missed').map((entry) => {
        const row = callRowSummary(entry.event); const kind = entry.event.mode === 'video' ? 'video' : 'voice';
        return <li key={`${entry.roomId}-${entry.id}`} className={`call-history-row call-history-row--${row.tone}`}>
          <Avatar label={entry.name} size="medium" />
          <span className="call-history-row__copy"><strong>{entry.name}</strong><small>{row.title}{row.duration ? ` · ${row.duration}` : ''}</small></span>
          <time className="call-history-row__time">{callTimeLabel(entry.timestamp)}</time>
          <Button variant="secondary" className="btn--icon" aria-label={`Call back ${entry.name} (${kind})`} title={`Call back (${kind})`} disabled={callActive || startingCall !== undefined}
            onClick={() => { setCallMessage(''); setCallBack({ roomId: entry.roomId, mode: entry.event.mode }); if (channelHash !== entry.roomId) onOpenConversation(entry.roomId); }}>
            <U2Icon name={entry.event.mode === 'video' ? 'video' : 'calls'} size={18} />
          </Button>
        </li>;
      })}</ul>}
    </section>
    <section className="calls-note"><span className="calls-note__dot" /><p>Call history is saved locally in this device’s encrypted conversation history. Microphone or camera access is requested only when you start or accept a call.</p></section>
  </main>;
};
