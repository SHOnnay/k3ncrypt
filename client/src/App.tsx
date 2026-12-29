import { FileProvider } from './context/FileContext';
/**
 * Main App component
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { MediaMessageWorkflow } from '@chat-e2ee/service';
import { useChat } from './context/ChatContext';
import { SetupOverlay, type SetupEntry } from './components/SetupOverlay/SetupOverlay';
import { sharedSearchIndex } from './product/messageSearch';
import { clearMessageFocus } from './product/messageFocus';
import { PendingCheck } from './product/pendingCheck';
import { ChatContainer } from './components/ChatContainer/ChatContainer';
import { Sidebar } from './components/AppShell/Sidebar';
import { SettingsPanel } from './components/Settings/SettingsPanel';
import './styles/global.css';
import { debugError } from './utils/debug';
import { MediaProvider } from './context/MediaContext';
import { HttpAttachmentGateway } from './media/HttpAttachmentGateway';
import { getRuntimeConfig } from './config/runtimeConfig';
import { WorkspaceSection } from './components/AppShell/WorkspaceSection';
import { CallOverlay } from './components/CallOverlay/CallOverlay';
import { classifySafeDiagnostic, logSafeFailure, safeFailureCopy, type SafeDiagnosticCode } from './product/safeDiagnostics';
import { SafeDiagnosticDetails } from './components/common/SafeDiagnosticDetails';
import { ChatListScreen } from './components/ChatList/ChatListScreen';
import { useIsPhone } from './hooks/useIsPhone';
import { useBackLayer } from './hooks/useBackLayer';
import { UpdateNotice } from './components/common/UpdateNotice';

const AppContent: React.FC = () => {
  const { initializeChat, openConversation, attachmentRequestHeaders, privacyPreferences, accountState, conversations, channelHash, plaintextSession } = useChat();
  const isPhone = useIsPhone();
  // Phone: one screen at a time. The chat list is home; a conversation opens full screen and Back returns to the list.
  const [phoneChatOpen, setPhoneChatOpen] = useState(false);
  const autoListShown = React.useRef(false);
  const [showSetup, setShowSetup] = useState(true);
  const [error, setError] = useState<string>('');
  const [initializationError, setInitializationError] = useState<string>('');
  const [isInitializing, setIsInitializing] = useState(true);
  const [showSettings, setShowSettings] = useState(false);
  const [showVerification, setShowVerification] = useState(false);
  const [errorDiagnostic, setErrorDiagnostic] = useState<SafeDiagnosticCode>();
  const [activeSection, setActiveSection] = useState<'chats' | 'contacts' | 'calls'>('chats');
  const [backgrounded, setBackgrounded] = useState(false);
  const [setupEntry, setSetupEntry] = useState<SetupEntry>();
  /** Contacts' Invite someone / Scan QR / Paste invite link open the existing invite and join screens. */
  const openSetup = (view: SetupEntry['view']) => { setSetupEntry({ view, nonce: Date.now() }); setActiveSection('chats'); setShowSetup(true); };
  useEffect(() => { if (!showSetup) setSetupEntry(undefined); }, [showSetup]);
  const exitSetupToContacts = () => { setShowSetup(false); setActiveSection('contacts'); };
  const mediaWorkflow = useMemo(() => new MediaMessageWorkflow(new HttpAttachmentGateway(getRuntimeConfig().baseUrl ?? '', attachmentRequestHeaders)), [attachmentRequestHeaders]);
  const openVerification = () => { setShowVerification(true); setShowSettings(true); };
  const reportConversationOpenFailure = (cause: unknown) => {
    const code = classifySafeDiagnostic('conversation-open', cause);
    if (code === 'CONVERSATION_OPEN_SUPERSEDED') return;
    logSafeFailure('conversation_open_failed', code);
    setErrorDiagnostic(code);
    setError(safeFailureCopy('conversation-open', code));
  };
  // Contacts → "Check again" on a changed security number: the check panel works on the open chat's identity.
  const pendingCheck = React.useRef(new PendingCheck()).current;
  const checkContact = (roomId: string) => {
    if (roomId === channelHash) { openVerification(); return; }
    setActiveSection('chats');
    beginConversationOpen(roomId);
    pendingCheck.request(roomId);
  };
  useEffect(() => { if (pendingCheck.landed(channelHash)) openVerification(); }, [channelHash]);
  useEffect(() => { if (accountState !== 'ready') pendingCheck.clear(); }, [accountState]);
  const beginConversationOpen = (roomId: string) => {
    pendingCheck.opening(roomId);
    setPhoneChatOpen(true);
    setError('');
    setErrorDiagnostic(undefined);
    void openConversation(roomId).catch(reportConversationOpenFailure);
  };

  // A chat showing on a wide screen stays showing if the window narrows to phone width.
  useEffect(() => { if (!isPhone && activeSection === 'chats' && !showSetup && channelHash) setPhoneChatOpen(true); }, [isPhone, activeSection, showSetup, channelHash]);

  // Phone Back: a chat goes back to the list, another section goes back to Chats.
  useBackLayer(isPhone && activeSection !== 'chats' && !showSetup, () => { setActiveSection('chats'); });
  useBackLayer(isPhone && showSetup && (autoListShown.current || setupEntry !== undefined), () => { if (setupEntry) setActiveSection('contacts'); setShowSetup(false); });
  useBackLayer(isPhone && activeSection === 'chats' && phoneChatOpen && !showSetup, () => { setPhoneChatOpen(false); });

  const retryInitialization = useCallback(async () => {
    setIsInitializing(true);
    setInitializationError('');
    try {
      await initializeChat();
    } catch (err) {
      setInitializationError('Couldn’t connect to K3NCRYPT yet. Check your connection and try again.');
      debugError('Initialization failed', err);
    } finally {
      setIsInitializing(false);
    }
  }, [initializeChat]);

  useEffect(() => { void retryInitialization(); }, [retryInitialization]);

  // Search keeps decrypted text in memory only while unlocked; locking forgets it.
  useEffect(() => { if (accountState !== 'ready') { sharedSearchIndex.clear(); clearMessageFocus(); } }, [accountState]);
  // Another unlocked session (account switch, re-unlock) never sees the previous one's index.
  useEffect(() => () => { sharedSearchIndex.clear(); clearMessageFocus(); }, [plaintextSession]);

  // Phone: once the vault is open and there are chats, land on the chat list instead of the invite screen.
  useEffect(() => {
    if (!isPhone || autoListShown.current || accountState !== 'ready') return;
    if (!conversations.some((conversation) => !(conversation.relationship === 'invitation' && !conversation.remoteAddress))) return;
    if (window.location.hash.length > 1) return;
    autoListShown.current = true;
    setShowSetup(false);
  }, [isPhone, accountState, conversations]);

  useEffect(() => {
    const update = () => setBackgrounded(document.visibilityState !== 'visible');
    document.addEventListener('visibilitychange', update); update();
    return () => document.removeEventListener('visibilitychange', update);
  }, []);

  const listShown = isPhone && activeSection === 'chats' && !phoneChatOpen && !showSetup && accountState === 'ready';
  return (
    <div className={`app-shell ${privacyPreferences.blurSensitiveContent && backgrounded ? 'app-shell--privacy-blur' : ''} ${isPhone && activeSection === 'chats' && phoneChatOpen && !showSetup ? 'app-shell--in-chat' : ''}`}>
      <Sidebar
        isWelcomeActive={showSetup}
        activeSection={activeSection}
        onNavigate={(section) => { setActiveSection(section); setShowSetup(false); if (section === 'chats' && isPhone) setPhoneChatOpen(false); }}
        onNewConversation={() => { setActiveSection('chats'); setShowSetup(true); }}
        onOpenConversation={(roomId) => {
          setActiveSection('chats');
          setShowSetup(false);
          if (roomId) beginConversationOpen(roomId);
        }}
        onOpenSettings={() => setShowSettings(true)}
        settingsOpen={showSettings}
      />
      <section className="conversation-workspace" aria-label="Conversation workspace">
        <SetupOverlay entry={setupEntry} onExit={exitSetupToContacts} onOpenInvitation={(roomId) => { setActiveSection('chats'); setShowSetup(false); beginConversationOpen(roomId); }} onModernSetupComplete={() => {
          // Invitation fragments contain bearer authorization material. Once
          // setup or restore succeeds, keep them out of the active app URL.
          window.history.replaceState(null, '', window.location.pathname);
          setShowSetup(false);
        }} isHidden={!showSetup} />
        {activeSection === 'chats' ? <MediaProvider workflow={mediaWorkflow}><FileProvider>
          {/* The chat stays mounted (hidden) behind the phone list, so transfers, drafts and recordings are not dropped by Back. */}
          {listShown && <ChatListScreen
            onOpenConversation={(roomId) => beginConversationOpen(roomId)}
            onNewConversation={() => { setActiveSection('chats'); setShowSetup(true); }}
            onOpenSettings={() => setShowSettings(true)} />}
          <ChatContainer isHidden={showSetup || listShown} onBack={isPhone ? () => setPhoneChatOpen(false) : undefined} onNewConversation={() => { setActiveSection('chats'); setShowSetup(true); }} onVerifyContact={openVerification} />
        </FileProvider></MediaProvider> : !showSetup && <WorkspaceSection section={activeSection} onInvite={openSetup} onCheckContact={checkContact} onNewConversation={() => { setActiveSection('chats'); setShowSetup(true); }} onOpenConversation={(roomId) => {
          setActiveSection('chats');
          beginConversationOpen(roomId);
        }} />}
      </section>
      <SettingsPanel isOpen={showSettings} initialView={showVerification ? 'verification' : 'settings'} onClose={() => { setShowSettings(false); setShowVerification(false); }} />
      <CallOverlay />
      {!initializationError && !error && <UpdateNotice />}
      {(initializationError || error) && (
        <div className="app-error" role="alert">
          {initializationError || error}
          {error && <SafeDiagnosticDetails code={errorDiagnostic} />}
          {initializationError && <button className="app-error__retry" type="button" disabled={isInitializing} onClick={() => void retryInitialization()}>{isInitializing ? 'Connecting…' : 'Try again'}</button>}
        </div>
      )}
    </div>
  );
};

export default AppContent;
