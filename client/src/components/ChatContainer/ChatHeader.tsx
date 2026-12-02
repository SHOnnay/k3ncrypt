/**
 * Chat header component
 */

import React, { useState } from 'react';
import { useChat } from '../../context/ChatContext';
import { Button } from '../common/Button';
import { CopyIcon, TrashIcon } from '../common/icons';
import { Avatar } from '../common/Avatar';
import { U2Icon } from '../common/U2Icon';
import { StatusPill } from '../common/StatusPill';
import { deriveSecurityVisibility } from '../../product/securityVisibility';
import { callLaunchBlockMessage, getCallLaunchBlockReason } from '../../calls/callLaunchReadiness';
import './SecurityVisibility.css';
import './ChatHeader.css';
import { debugError } from '../../utils/debug';
import { contactDisplayName } from '../../content/copy';
import { removeContactConfirmation } from '../AppShell/ConversationArchiveButton';
import { checkCopy, checkName, checkState } from '../../content/checkCopy';
import { useOpenCheck } from '../../context/CheckContactContext';
import { useConnectionNotice } from '../../hooks/useConnectionNotice';
import { connectionNoticeCopy } from '../../product/connectionStatus';
import { connectionCopy } from '../../content/checkCopy';

const OPENING_REASON = 'Opening this chat… Calls and Remove contact are available once it is connected.';

interface ChatHeaderProps {
  onStartCall: () => void;
  onStartVideoCall: () => void;
  disableStartCall?: boolean;
  onBack?: () => void;
  /** Something the person did waits for the connection (a message, a file, a typed draft). */
  pendingWork?: boolean;
}

export const ChatHeader: React.FC<ChatHeaderProps> = ({ onStartCall, onStartVideoCall, disableStartCall = false, onBack, pendingWork = false }) => {
  const { isConnected, channelHash, openingRoomId, deleteChannel, sessionHealth: joinedSessionHealth, conversations, contactIdentity: joinedContactIdentity, pendingConversation, conversationOpenError, savedContactVerification = {}, protocolMode: joinedProtocolMode } = useChat();
  const [hashCopied, setHashCopied] = useState(false);
  const openCheck = useOpenCheck();
  // Web gap 5: a saved chat still opening is shown with what this device already knows about it.
  const opening = Boolean(openingRoomId);
  const shownRoomId = openingRoomId || channelHash || '';
  const protocolMode = opening ? 'modern' : joinedProtocolMode;
  const sessionHealth = opening ? undefined : joinedSessionHealth;
  const contactIdentity = opening ? undefined : joinedContactIdentity;
  const connected = !opening && isConnected;
  // Reconnecting is silent; a notice only after 5 s with work waiting, or when the browser says offline.
  const notice = useConnectionNotice(connected, pendingWork);
  const statusCopy = connected ? { label: connectionCopy.connected, help: undefined } : notice === 'none' ? undefined : connectionNoticeCopy(notice);
  const statusTone = connected ? 'connected' : notice === 'offline' ? 'offline' : 'connecting';
  const activeConversation = conversations.find((conversation) => conversation.roomId === shownRoomId)
    ?? (protocolMode === 'legacy' && channelHash ? { roomId: channelHash, label: 'Private conversation', remoteDisplayName: undefined, localNickname: undefined } : undefined);
  const contactLabel = contactDisplayName(activeConversation?.label, activeConversation?.roomId, activeConversation?.remoteDisplayName, activeConversation?.localNickname);
  const roomLabel = (roomId: string) => {
    const conversation = conversations.find((item) => item.roomId === roomId);
    return contactDisplayName(conversation?.label, roomId, conversation?.remoteDisplayName, conversation?.localNickname);
  };
  const savedCheck = opening ? savedContactVerification[shownRoomId] : undefined;
  // While opening, the badge comes from this device's saved check state (only checked or not checked can open).
  const savedContact = savedCheck === 'verified' || savedCheck === 'unverified' ? { verification: savedCheck, changeStatus: 'unchanged' as const } : undefined;
  const securityVisibility = deriveSecurityVisibility({
    contact: opening ? savedContact : protocolMode === 'modern' ? contactIdentity : undefined,
    sessionHealth: protocolMode === 'modern' ? sessionHealth : undefined,
    protocol: protocolMode,
  });
  const contactCheck = opening ? (savedCheck === 'verified' ? 'checked' : undefined)
    : protocolMode === 'modern' && contactIdentity ? checkState(contactIdentity) : undefined;
  const participantMessage = securityVisibility.identityChange === 'changed-pending-review'
    ? undefined
    : activeConversation && protocolMode === 'modern' && sessionHealth === 'unhealthy'
      ? `Your secure connection with ${checkName(contactLabel)} needs renewing.`
      : activeConversation && protocolMode === 'modern' && sessionHealth === 'renewal-pending'
        ? 'Waiting for your contact to review the connection update.'
        : undefined;
  const callLaunchBlockReason = getCallLaunchBlockReason({
    hasConversation: Boolean(activeConversation && activeConversation.roomId === channelHash),
    protocolMode,
    connected: isConnected,
    sessionHealth: joinedSessionHealth,
    verification: contactIdentity?.verification,
    changeStatus: contactIdentity?.changeStatus,
    callInProgress: disableStartCall,
  });

  const handleCopyHash = () => {
    navigator.clipboard.writeText(window.location.href);
    setHashCopied(true);
    setTimeout(() => setHashCopied(false), 2000);
  };

const handleDelete = async () => {
  if (!window.confirm(removeContactConfirmation(contactLabel))) return;

  try {
    await deleteChannel();
    window.location.hash = ''; // Clear URL hash
  } catch (err) {
    debugError('Conversation deletion failed', err);
    alert('Could not remove this contact. Please retry.');
  }
};

  return (
    <header className={`chat-header glass ${isConnected ? 'active' : ''}`}>
      {onBack && <button type="button" className="chat-header__back" aria-label="Back to chats" onClick={onBack}><U2Icon name="back" size={20} /></button>}
      <Avatar label={contactLabel} size="medium" />
      <div className="header-info">
        <div className="title-row">
          <h2 className="channel-title">{contactLabel}</h2>
          {activeConversation && contactCheck === 'checked' && <U2Icon name="check" size={16} title="Checked on this device" className="chat-header__check" />}
          {activeConversation && <StatusPill tone="neutral" className="u2-pill--secondary">{protocolMode === 'modern' ? 'Encrypted chat' : 'Private chat'}</StatusPill>}
          {activeConversation && <StatusPill tone={securityVisibility.verification === 'verified' ? 'positive' : 'quiet'} className={securityVisibility.verification === 'verified' ? 'u2-pill--secondary' : 'u2-pill--caption'}>{securityVisibility.badgeLabel}</StatusPill>}
          {activeConversation && contactCheck === 'unchecked' && <Button className="btn--tiny check-header-button" variant="secondary" onClick={openCheck}>Check</Button>}
        </div>
        {activeConversation && protocolMode === 'legacy' && (
          <div className="hash-badge-container">
            <StatusPill tone="quiet">Private conversation</StatusPill>
            <Button
              className="btn--icon btn--tiny"
              variant="secondary"
              onClick={handleCopyHash}
              title="Copy conversation link"
              aria-label="Copy conversation link"
            >
              <CopyIcon size={14} />
            </Button>
            {hashCopied && <span className="copy-feedback-small">Copied!</span>}
          </div>
        )}
        {activeConversation && statusCopy && <p className={`connection-status connection-status--${statusTone}`} role="status" aria-label="Connection"><span className="connection-status__dot" aria-hidden="true" /><strong>{statusCopy.label}</strong>{statusCopy.help && <span> {statusCopy.help}</span>}</p>}
        {participantMessage && <p id="participant-info" className="participant-info" role={securityVisibility.identityChange === 'changed-pending-review' ? 'alert' : 'status'}>{participantMessage}{sessionHealth === 'unhealthy' && <> <Button className="btn--tiny" variant="secondary" onClick={openCheck}>Review</Button></>}</p>}
        {pendingConversation && !opening && <p className="participant-info" role="status">Opening {roomLabel(pendingConversation.roomId)}… The current conversation remains active until it is ready.</p>}
        {conversationOpenError && <p className="participant-info" role="status">Could not open {roomLabel(conversationOpenError.roomId)}. Your current conversation remains open.</p>}
        {callLaunchBlockReason && <p id="call-launch-reason" className="call-launch-reason" role="status">{opening ? OPENING_REASON : callLaunchBlockMessage(callLaunchBlockReason)}</p>}
      </div>
      <div className="header-actions">
        <Button
          className="btn--icon"
          variant="secondary"
          onClick={onStartCall}
          title="Start Audio Call"
          aria-label="Start audio call"
          aria-describedby={callLaunchBlockReason ? 'call-launch-reason' : undefined}
          disabled={Boolean(callLaunchBlockReason)}
        >
          <U2Icon name="calls" size={20} />
        </Button>
        <Button
          className="btn--icon"
          variant="secondary"
          onClick={onStartVideoCall}
          title="Start Video Call"
          aria-label="Start video call"
          aria-describedby={callLaunchBlockReason ? 'call-launch-reason' : undefined}
          disabled={Boolean(callLaunchBlockReason)}
        >
          <U2Icon name="video" size={20} />
        </Button>
        <details className="chat-more-menu">
          <summary className="btn btn--icon" aria-label="More conversation actions" title="More">
            <U2Icon name="more" size={20} />
          </summary>
          <div className="chat-more-menu__panel">
            <button type="button" className="chat-more-menu__delete" onClick={handleDelete} disabled={!activeConversation || opening}>
              <TrashIcon size={16} />
              Remove contact
            </button>
          </div>
        </details>
      </div>
      {activeConversation && contactCheck === 'changed' && <div className="check-banner check-banner--changed check-banner--full" role="alert"><p>{checkCopy.changed(checkName(contactLabel))}</p><Button variant="primary" onClick={openCheck}>{checkCopy.checkAgain}</Button></div>}
    </header>
  );
};
