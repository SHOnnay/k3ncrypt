/**
 * Main chat container component
 */

import { contactsCopy } from '../../content/checkCopy';
import React, { useState } from 'react';
import { useChat } from '../../context/ChatContext';
import { CheckContactProvider } from '../../context/CheckContactContext';
import { ChatHeader } from './ChatHeader';
import { MessagesArea } from './MessagesArea';
import { ChatFooter } from './ChatFooter';
import './ChatContainer.css';
import { debugError } from '../../utils/debug';
import { Button } from '../common/Button';
import { PlusIcon } from '../common/icons';
import { callStartFailureMessage } from '../../calls/callLaunchReadiness';
import { CallOutcome } from './CallOutcome';
import { emptyStateOpenStatus } from '../../product/conversationOpenCopy';
import { contactDisplayName } from '../../content/copy';
import { useFiles } from '../../context/FileContext';
import { fileTransferCopy } from '../../product/fileTransferCopy';
import { pendingUserWork } from '../../product/connectionStatus';

interface ChatContainerProps {
  isHidden: boolean;
  onNewConversation: () => void;
  onVerifyContact: () => void;
  /** Phone only: goes back up one level to the chat list. */
  onBack?: () => void;
}

export const ChatContainer: React.FC<ChatContainerProps> = ({ isHidden, onNewConversation, onVerifyContact, onBack }) => {
  const { startCall, startVideoCall, callLifecycleState, callError: remoteCallError, conversations, channelHash, openingRoomId, protocolMode, pendingConversation, conversationOpenError, messages: joinedMessages, displayedMessages } = useChat();
  const messages = displayedMessages ?? joinedMessages;
  const { transfer } = useFiles();
  const [isStartingCall, setIsStartingCall] = useState<boolean>(false);
  const [callError, setCallError] = useState('');
  const isCallBusy = ['initiating', 'ringing', 'incoming', 'connecting', 'connected', 'ending'].includes(callLifecycleState);
  // Web gap 5: a saved chat that is still opening (no other chat on screen) is shown at once.
  const displayedRoomId = openingRoomId || channelHash || '';
  const activeDescriptor = conversations.find((conversation) => conversation.roomId === displayedRoomId);
  const [draftTyped, setDraftTyped] = useState(false);
  const pendingWork = pendingUserWork({ messages, transferActive: fileTransferCopy(transfer).active, draftTyped });
  // Bug A: your own unaccepted invitation is not a chat. Its room stays connected underneath so
  // the first introduction can arrive; the chat area shows the empty state until someone accepts.
  const activeIsOwnInvitation = activeDescriptor?.relationship === 'invitation' && !activeDescriptor.remoteAddress;
  const hasActiveConversation = (Boolean(activeDescriptor) && !activeIsOwnInvitation)
    || (protocolMode === 'legacy' && Boolean(channelHash));

  if (!hasActiveConversation) {
    const hasContacts = conversations.some((conversation) => !(conversation.relationship === 'invitation' && !conversation.remoteAddress));
    const openStatus = emptyStateOpenStatus({ pending: pendingConversation, error: conversationOpenError }, (roomId) => {
      const item = conversations.find((conversation) => conversation.roomId === roomId);
      return contactDisplayName(item?.label, roomId, item?.remoteDisplayName, item?.localNickname);
    });
    return <main className={`chat-empty-page ${isHidden ? 'hidden' : ''}`} aria-label="Chats">
      <div className="chat-empty-card">
        <span className="chat-empty-mark" aria-hidden="true"><img src="/branding/k3ncrypt-cluster-white.svg" alt="" /></span>
        {/* Bug A: an own pending invitation is never presented here; it lives on the Invite screen. */}
        <h1>{hasContacts ? 'Choose a conversation' : contactsCopy.chatsEmptyTitle}</h1>
        <p>{hasContacts ? 'Select a saved contact from the list to open your conversation.' : contactsCopy.emptyHelp}</p>
        {openStatus && <p className={`chat-empty-open-status chat-empty-open-status--${openStatus.kind}`} role={openStatus.kind === 'failed' ? 'alert' : 'status'} aria-live="polite">{openStatus.text}</p>}
        {!hasContacts && <Button variant="primary" onClick={onNewConversation}><PlusIcon size={17} /> {contactsCopy.inviteTitle}</Button>}
      </div>
    </main>;
  }

  const handleStartCall = async () => {
    try {
      setCallError('');
      setIsStartingCall(true);
      await startCall();
    } catch (err) {
      debugError('Call start failed', err);
      setCallError(callStartFailureMessage(err, 'audio'));
    } finally {
      setIsStartingCall(false);
    }
  };

  const handleStartVideoCall = async () => {
    try {
      setCallError('');
      setIsStartingCall(true);
      await startVideoCall();
    } catch (err) {
      debugError('Video call start failed', err);
      setCallError(callStartFailureMessage(err, 'video'));
    } finally {
      setIsStartingCall(false);
    }
  };

  return (
    <>
      <CheckContactProvider value={onVerifyContact}>
      <div id="chat-container" className={`chat-container ${isHidden ? 'hidden' : ''}`}>
        <ChatHeader pendingWork={pendingWork} onBack={onBack} onStartCall={handleStartCall} onStartVideoCall={handleStartVideoCall} disableStartCall={isCallBusy || isStartingCall} />
        {(callError || remoteCallError) && <div className="chat-call-error" role="alert">{remoteCallError || callError}</div>}
        {!callError && !remoteCallError && <CallOutcome />}
        <MessagesArea />
        <ChatFooter onVerifyContact={onVerifyContact} onDraftTyped={setDraftTyped} />
      </div>
      </CheckContactProvider>
    </>
  );
};
