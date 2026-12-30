import { createWebBackup } from '../product/backupExport';
import { enrichInvitationExpiries } from '../product/invitationExpiryEnrichment';
import { probeConversationRoom, probeInvitationExpiry } from '../product/conversationRoom';
import { ConversationSelection, commitPreparedSelection } from '../product/conversationSelection';
import { authoritativeTerminal, conversationDiagnostic, conversationEligibility, conversationFailure, diagnoseOrphanedConversationRecords, observeAuthoritativeRoomState, readConversationIndex, roomObservationCurrent, type ConversationDiagnostic } from '../product/conversationEligibility';
import { classifySafeDiagnostic, type SafeDiagnosticCode } from '../product/safeDiagnostics';
import { LocalCallHistory, buildCallHistory, type CallHistoryEntry } from '../product/callHistory';
import { recordCallFailure } from '../calls/callFailureCode';
import { callConnectionConfig, relayFailureMessage } from '../calls/connectionHelper';
import { CallWakeCoordinator } from '../calls/callWake';
import { contactDisplayName, sessionNoteText, type SessionNote, type UnlockPhase } from '../content/copy';
import { readResendableMessages } from '../product/resendHistory';
import { readFileDetails, rememberFileDetails, type FileDetails } from '../product/fileDetails';
import { parseFileReference } from '@chat-e2ee/service';
/**
 * Chat context provider for explicit legacy and modern service paths.
 */

import React, { createContext, useContext, ReactNode, useState, useCallback, useEffect, useRef, useMemo } from 'react';
import { createChatInstance, utils, BrowserSecureStorage, IndexedDbVaultPersistence, ModernConversation, parseEncryptedMediaMessage, BrowserCallTransport, ProductionCallNegotiator, MultiplexedRelayConnection, ContactIdentityRegistry, ConversationModeStore, readContactRemovalRequest, purgeRemovedConversation, revokeContactRoute } from '@chat-e2ee/service';
import type { IChatE2EE, IE2ECall, CallLifecycleState, CallLifecycleUpdate, StoredContactIdentity, AuthenticatedCallComposition, EnrollmentRequest, EnrollmentApprovalPacket, DeviceControlEvent, LifecycleStateSnapshot, ModernConnectionDetails } from '@chat-e2ee/service';
import { ChatContextType, InviteInfo, Message } from '../types/index';
import { createMessage } from '../utils/messageHandling';
import { playBeep } from '../utils/audioNotification';
import { getRuntimeConfig } from '../config/runtimeConfig';
import { debugError } from '../utils/debug';
import { bindPageHideCallTermination } from '../calls/pagehideTermination';
import { CALLS_PAUSED_NUMBER_CHANGED, CHECK_BEFORE_CALLING, callAttemptClearsError, checkFailureKind } from '../calls/callLaunchReadiness';
import { loadVodozemacBindings } from '../crypto/vodozemacModule';
import { readConversationDescriptors, readRemovedRooms, removeConversationDescriptor, saveConversationDescriptor, updateConversationDescriptor, type ConversationDescriptor } from '../product/sessionStore';
import { readProfileName, readLocalProfile, writeProfileName } from '../product/profileStore';
import { PRIVACY_PREFERENCES_KEY, readPrivacyPreferences, updateStoredPrivacyPreferences, type PrivacyPreferences } from '../product/preferences';
import { closeNotifications, deliverNotification, notificationSenderName, notificationTag } from '../product/notifications';
import { bootAccountState, createLockGate, lockVaultSession, openLockChannel } from '../product/sessionLock';
import { callKeepsAppInUse, createIdleLockWatcher } from '../product/idleLock';
import { useReloadHold } from '../hooks/useReloadHold';
import { addUnread, callAlertStep, clearUnread, isMuteActive, planIncomingMessage, shouldAlertCall, shouldOfferNotificationPermission, tabTitle, totalUnread, type UnreadCounts } from '../product/alerts';
import { mutedRooms, nextMuteExpiry, readMuteTimes, setChatMute, type MuteChoice, type MuteTimes } from '../product/mutedChats';
import { dropChatListEntry, entryFromHistory, mergeChatList, readChatList, saveChatList, withoutRooms, type ChatListEntry, type ChatListSnapshot } from '../product/chatListSnapshot';
import { drainRemovalOutbox, purgeProductRecords } from '../product/contactRemoval';
import { readUnread, sanitizeUnread, writeUnread } from '../product/unreadStore';
import { playMessageSound } from '../utils/sounds';
import { prepareHeldTextRetry, prepareMessageAcceptance, readMessages, writeMessages } from '../product/messageStore';
import { readSearchHistory } from '../product/searchHistory';
import { createRoomState, updateRoomState, type RoomState } from '../product/roomState';
import { NOT_SENT_STILL_OPENING, QueuedSends, flushQueuedSends, isQueuedSendId, openableWhileJoining, queuedSendAllowed } from '../product/queuedSends';
import { encodeSignedModernInvitation, type ParsedModernInvite } from '../utils/urlHash';

import { PROFILE_PREFIX, decodeProfileMessage, encodeProfileMessage, prepareProfileAcceptance } from '../product/profileMetadata';
import { muxClientEnabled } from '../product/muxFeatureGate';

const ChatContext = createContext<ChatContextType | undefined>(undefined);
const MUX_STAGE1_ENABLED = (() => {
  const env = (import.meta as ImportMeta & { env?: {
    DEV?: boolean;
    PROD?: boolean;
    VITE_K3NCRYPT_MUX_STAGE1?: string;
    VITE_K3NCRYPT_MUX_PRODUCTION_OPT_IN?: string;
  } }).env;
  return muxClientEnabled(env);
})();

const callSetupFailure = (error: unknown): { kind: 'verification-required' | 'media-denied' | 'media-failed' | 'signaling-failed'; message: string } => {
  // M3c: code first; message text only for untagged errors.
  const relayMessage = relayFailureMessage(error);
  if (relayMessage) return { kind: 'signaling-failed', message: relayMessage };
  const checkKind = checkFailureKind(error);
  if (checkKind) return { kind: 'verification-required', message: checkKind === 'number-changed' ? CALLS_PAUSED_NUMBER_CHANGED : CHECK_BEFORE_CALLING };
  const source = error instanceof Error ? error.message.toLowerCase() : '';
  if (source.includes('verification') || source.includes('identity') || source.includes('review')) {
    return { kind: 'verification-required', message: CHECK_BEFORE_CALLING };
  }
  if (source.includes('permission') || source.includes('denied') || source.includes('dismissed')) {
    return { kind: 'media-denied', message: 'Microphone or camera permission was denied or dismissed. Allow the required permission and retry.' };
  }
  if (source.includes('camera')) return { kind: 'media-failed', message: 'Camera is unavailable. Check the camera and try again.' };
  if (source.includes('microphone')) return { kind: 'media-failed', message: 'Microphone is unavailable. Check the microphone and try again.' };
  if (source.includes('media') || source.includes('capture') || source.includes('device')) {
    return { kind: 'media-failed', message: 'Call media is unavailable. Check the microphone and camera, then retry.' };
  }
  return { kind: 'signaling-failed', message: 'Call negotiation could not start. Check your connection and retry.' };
};

const callStartDiagnostic = (stage: 'conversation' | 'support' | 'invite', error?: unknown): void => {
  const diagnostics = globalThis as typeof globalThis & { __K3NCRYPT_TEST_ONLY_DIAGNOSTICS__?: boolean };
  if (process.env.NODE_ENV !== 'production' && diagnostics.__K3NCRYPT_TEST_ONLY_DIAGNOSTICS__ === true) {
    const message = error instanceof Error ? error.message.toLowerCase() : '';
    const reason = message.includes('device') && message.includes('trust') ? 'device-trust'
      : message.includes('identity') || message.includes('verification') ? 'identity-authority'
        : message.includes('session') ? 'session'
          : message.includes('closed') || message.includes('not ready') || message.includes('unavailable') ? 'not-ready'
            : message.includes('socket') || message.includes('transport') || message.includes('network') || message.includes('fetch') || message.includes('send') ? 'transport'
              : message.includes('call') || message.includes('state') ? 'call-state' : 'unknown';
    console.info(`k3ncrypt-call-start-failed:${stage}:${reason}`);
  }
};

const conversationOpenStage = (stage: 'started' | 'same-room' | 'eligible' | 'candidate-started' | 'history-loaded' | 'candidate-connect-started' | 'session-connected' | 'connected' | 'failed'): void => {
  const diagnostics = globalThis as typeof globalThis & { __K3NCRYPT_TEST_ONLY_DIAGNOSTICS__?: boolean };
  if (process.env.NODE_ENV !== 'production' && diagnostics.__K3NCRYPT_TEST_ONLY_DIAGNOSTICS__ === true && typeof document !== 'undefined') {
    document.documentElement.dataset.k3ncryptConversationOpen = stage;
    console.info(`k3ncrypt-conversation-open:${stage}`);
  }
};

const testOnlyMessageFlow = (eventId: string | undefined, roomId: string, stage: string, state?: string): void => {
  const diagnostics = globalThis as typeof globalThis & {
    __K3NCRYPT_TEST_ONLY_DIAGNOSTICS__?: boolean;
    __k3ncryptMessageFlowEvents?: Array<{ eventId: string; roomId: string; stage: string; state?: string }>;
    __K3NCRYPT_RECORD_MESSAGE_FLOW__?: (event: { eventId: string; roomId: string; stage: string; state?: string }) => void;
  };
  if (process.env.NODE_ENV === 'production' || diagnostics.__K3NCRYPT_TEST_ONLY_DIAGNOSTICS__ !== true || !eventId || !/^[0-9a-f-]{36}$/i.test(eventId) || !/^[0-9a-f-]{36}$/i.test(roomId)) return;
  const event = { eventId, roomId, stage, ...(state ? { state } : {}) };
  const events = diagnostics.__k3ncryptMessageFlowEvents ??= [];
  events.push(event);
  if (events.length > 256) events.splice(0, events.length - 256);
  diagnostics.__K3NCRYPT_RECORD_MESSAGE_FLOW__?.(event);
};

const displayMessage = (sender: string, text: string, type: Message['type']): Message => {
  if (text.startsWith('k3ncrypt-file-')) {
    try { const r = parseFileReference(text); return { ...createMessage(sender, 'Protected file', type), media: { kind: 'file', size: r.context.fileSize, reference: text } }; }
    catch { return createMessage(sender, 'Protected file unavailable', type); }
  }
  try {
    const media = parseEncryptedMediaMessage(text);
    if (!media) throw new Error('not media');
    return { ...createMessage(sender, `Protected ${media.kind}`, type), media: { kind: media.kind, mimeType: media.mimeType, size: media.size, reference: text } };
  } catch {
    if (text.startsWith('k3ncrypt-media-v1:')) return { ...createMessage(sender, 'Protected media unavailable', type), media: { kind: 'file' } };
    return createMessage(sender, text, type);
  }
};

type ModernCallReceiver = {
  conversation: ModernConversation;
  composition: AuthenticatedCallComposition;
  stateUnsubscribe: () => void;
  protocolUnsubscribe: () => void;
};

export const ChatProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const [chat, setChat] = useState<IChatE2EE | null>(null);
  const [modern, setModern] = useState<ModernConversation | null>(null);
  const [modernCallComposition, setModernCallComposition] = useState<AuthenticatedCallComposition | null>(null);
  const [modernCallId, setModernCallId] = useState<string>();
  const [protocolMode, setProtocolMode] = useState<'legacy' | 'modern'>('legacy');
  const [ownFingerprint, setOwnFingerprint] = useState<string>();
  const [contactIdentity, setContactIdentity] = useState<StoredContactIdentity>();
  const [deviceLifecycleState, setDeviceLifecycleState] = useState<LifecycleStateSnapshot>();
  const [pendingDeviceEnrollment, setPendingDeviceEnrollment] = useState<EnrollmentRequest>();
  const [pendingDeviceApproval, setPendingDeviceApproval] = useState<EnrollmentApprovalPacket>();
  const [vault, setVault] = useState<BrowserSecureStorage>();
  const selectedConversation = useRef<ModernConversation>();
  const selectedConnection = useRef<{ roomId: string; capability: string; conversation: ModernConversation; details: ModernConnectionDetails }>();
  const callConversationRooms = useRef(new WeakMap<ModernConversation, string>());
  const callReceivers = useRef(new Map<ModernConversation, ModernCallReceiver>());
  /** The conversation whose invite is being placed: its receiver must not be replaced until the call exists. */
  const placingCall = useRef<ModernConversation | null>(null);
  const callReceiverInstallations = useRef(new Map<ModernConversation, Promise<ModernCallReceiver>>());
  const callReceiverEpochs = useRef(new WeakMap<ModernConversation, number>());
  const muxConnection = useRef<MultiplexedRelayConnection>();
  const muxRoomIds = useRef(new Set<string>());
  const muxDetails = useRef(new Map<string, ModernConnectionDetails>());
  const muxConversations = useRef(new WeakSet<ModernConversation>());
  const selections = useRef(new ConversationSelection());
  const [unavailableConversations, setUnavailableConversations] = useState<ConversationDiagnostic[]>([]);
  const [orphanedConversationRecords, setOrphanedConversationRecords] = useState<{ roomIds: string[]; truncated: boolean; available: boolean }>();
  const [conversations, setConversations] = useState<ConversationDescriptor[]>([]);
  const [savedConversations, setSavedConversations] = useState<ConversationDescriptor[]>([]);
  const [callHistory, setCallHistory] = useState<CallHistoryEntry[]>([]);
  const [fileDetails, setFileDetails] = useState<Record<string, FileDetails>>({});
  const [savedContactVerification, setSavedContactVerification] = useState<Record<string, 'verified' | 'unverified' | 'review-required' | 'unknown'>>({});
  const invitationExpiryLookups = useRef(new Map<string, number | null>());
  const conversationsRef = useRef(conversations); conversationsRef.current = conversations;
  const conversationIndexGeneration = useRef(0);
  const sentProfiles = useRef(new WeakMap<ModernConversation, number>());
  const [profileDisplayName, setProfileDisplayNameState] = useState('You');
  const [accountState, setAccountState] = useState<'checking' | 'new' | 'locked' | 'ready'>('checking');
  const [sessionError, setSessionError] = useState<string>();
  const [sessionNotes, setSessionNotes] = useState<Record<string, SessionNote | undefined>>({});
  const [turnConfigured, setTurnConfigured] = useState(false);
  const [sessionHealth, setSessionHealth] = useState<'healthy' | 'unhealthy' | 'renewal-pending'>('healthy');
  const [syncStatus, setSyncStatus] = useState<'unavailable' | 'recovering' | 'ready' | 'blocked'>('unavailable');
  const [privacyPreferences, setPrivacyPreferences] = useState<PrivacyPreferences>(readPrivacyPreferences);
  const privacyPreferencesRef = useRef(privacyPreferences);
  const [permissionStatus, setPermissionStatus] = useState<{ microphone: PermissionState | 'unknown'; camera: PermissionState | 'unknown' }>({ microphone: 'unknown', camera: 'unknown' });
  const acceptedDeliveries = useRef(new Set<string>());
  const storedDeliveries = useRef(new Set<string>());
  const rejectedDeliveries = useRef(new Set<string>());
  const endCallRef = useRef<() => Promise<void>>(async () => undefined);
  const callNegotiator = useRef<ProductionCallNegotiator>();
  const modernCallCompositionRef = useRef<AuthenticatedCallComposition | null>(modernCallComposition);
  const verificationTerminationRef = useRef<() => Promise<void>>(async () => undefined);
  const verificationTerminationPending = useRef<Promise<void>>();
  const callSupportConversation = useRef<ModernConversation | null>(null);
  const callMediaUnsubscribe = useRef<(() => void) | null>(null);
  const callMediaFailureRef = useRef<'microphone-unavailable' | 'camera-unavailable' | undefined>();
  const locallyAcceptedCalls = useRef(new Set<string>());
  const [userId, setUserId] = useState<string>('');
  const vaultLocked = vault?.isLocked() ?? false;
  const plaintextSession = useMemo(() => accountState === 'ready' && !vaultLocked ? { isCurrent: () => !vault?.isLocked() } : undefined, [accountState, vault, ownFingerprint, vaultLocked]);
  const plaintextSessionRef = useRef(plaintextSession); plaintextSessionRef.current = plaintextSession;
  const [channelHash, setChannelHash] = useState<string>('');
  const [roomStates, setRoomStates] = useState<Record<string, RoomState<ModernConversation>>>({});
  const roomStatesRef = useRef(roomStates); roomStatesRef.current = roomStates;
  // Texts sent while a chat was still opening exist only in memory, in any chat: a reload would lose them.
  useReloadHold(Object.values(roomStates).some((room) => room.messages.some((message) => isQueuedSendId(message.id))));
  const [pendingConversation, setPendingConversation] = useState<{ roomId: string; operationId: number; fallback?: boolean }>();
  const [conversationOpenError, setConversationOpenError] = useState<{ roomId: string; operationId: number; code: SafeDiagnosticCode }>();
  const conversationOpenGeneration = useRef(0);
  const roomObservation = useRef<AbortController>();
  useEffect(() => () => roomObservation.current?.abort(), []);
  const [activeCallRoomId, setActiveCallRoomId] = useState<string>();
  const activeCallRoomIdRef = useRef<string>();
  // Web gap 5: with no chat on screen yet (after unlock, the first chat tapped on a phone, or only your own
  // unanswered invitation joined), the saved chat being opened is shown at once, so its history and composer are
  // there while the room joins. Only an accepted, established saved contact qualifies; a chat already on screen is
  // never replaced before the new one is ready.
  const joinedDescriptor = channelHash ? conversations.find((item) => item.roomId === channelHash) : undefined;
  const chatOnScreen = Boolean(channelHash) && !(joinedDescriptor?.relationship === 'invitation' && !joinedDescriptor.remoteAddress);
  // A fallback candidate of the unlock restore (the first saved chat failed) is never shown: the composer must not
  // move to another contact under the person's typing. A contact whose number changed is never shown here either.
  const openingDescriptor = !chatOnScreen && pendingConversation && !pendingConversation.fallback && pendingConversation.roomId !== channelHash
    && openableWhileJoining(savedContactVerification[pendingConversation.roomId])
    ? conversations.find((item) => item.roomId === pendingConversation.roomId &&
      item.relationship === 'accepted' && item.bootstrapState === 'ESTABLISHED' && Boolean(item.remoteAddress) && Boolean(item.remoteIdentityCommitment) && !item.locallyArchived) : undefined;
  const openingRoomId = openingDescriptor?.roomId;
  const displayedRoomId = openingRoomId || channelHash || '';
  const displayedContact = conversations.find((item) => item.roomId === displayedRoomId);
  const displayedSessionNote = sessionNoteText(sessionNotes[displayedRoomId], contactDisplayName(displayedContact?.label, displayedRoomId, displayedContact?.remoteDisplayName, displayedContact?.localNickname));
  /** What the chat on screen shows (may be a chat still opening). Only the message list and composer read it. */
  const displayedMessages = (displayedRoomId ? roomStates[displayedRoomId]?.messages : undefined) ?? [];
  /** The joined room's own history: the only list that is persisted, diagnosed or retried under channelHash. */
  const joinedRoom = channelHash ? roomStates[channelHash] : undefined;
  const joinedMessages = joinedRoom?.messages;
  // `messages` keeps its meaning (the joined room's list, paired with channelHash by every other reader).
  const messages = joinedMessages ?? [];
  const setRoomState = useCallback((roomId: string, update: Partial<Omit<RoomState<ModernConversation>, 'roomId'>>) => {
    setRoomStates(current => updateRoomState(current, roomId, update));
  }, []);
  const setRoomMessages = useCallback((roomId: string, update: Message[] | ((current: Message[]) => Message[])) => {
    setRoomStates((current) => {
      const previous = current[roomId]?.messages ?? createRoomState(roomId).messages;
      const next = typeof update === 'function' ? update(previous) : update;
      return next === previous ? current : updateRoomState(current, roomId, { messages: next });
    });
  }, []);
  const addMessage = useCallback((roomId: string, message: Message) => {
    setRoomMessages(roomId, (current) => [...current, message]);
  }, [setRoomMessages]);
  // N1: unread badges, per-chat mute (encrypted vault), message sound and background notification.
  const [unreadCounts, setUnreadCounts] = useState<UnreadCounts>({});
  // Mute end times per chat (null = Always). `muteClock` moves on when a timed mute ends, so the list redraws then.
  const [muteTimes, setMuteTimes] = useState<MuteTimes>({});
  const muteTimesRef = useRef(muteTimes); muteTimesRef.current = muteTimes;
  const [muteClock, setMuteClock] = useState(() => Date.now());
  const mutedChats = useMemo(() => mutedRooms(muteTimes, muteClock), [muteTimes, muteClock]);
  const mutedNow = (roomId: string): boolean => isMuteActive(muteTimesRef.current[roomId], Date.now());
  const openRoomRef = useRef(channelHash); openRoomRef.current = channelHash;
  /** Writes a pending chat-list snapshot now (page hide, lock). Set by the chat-list block below. */
  const flushChatListRef = useRef<() => Promise<void>>(async () => undefined);
  const [notificationOfferAnswered, setNotificationOfferAnswered] = useState(false);
  /** `senderChecked`: the contact is checked on this device and unchanged. Only then may an alert name them (see product/notifications). */
  const alertIncomingMessage = useCallback((roomId: string, text: string, senderChecked = false): void => {
    const preferences = privacyPreferencesRef.current;
    const plan = planIncomingMessage({
      roomId, openRoomId: openRoomRef.current || undefined,
      pageVisible: typeof document === 'undefined' || document.visibilityState === 'visible',
      muted: mutedNow(roomId), soundsEnabled: preferences.ringtoneEnabled, notificationsEnabled: preferences.notificationsEnabled,
    });
    if (plan.unread) setUnreadCounts((current) => addUnread(current, roomId));
    if (plan.sound) playMessageSound();
    if (plan.notify) {
      const sender = notificationSenderName(conversationsRef.current.find((item) => item.roomId === roomId));
      // The encrypted vault list is the only mute list here; the old plain list must not silently block notifications.
      deliverNotification({ kind: 'message', conversationId: roomId, ...(sender ? { sender } : {}), senderChecked, preview: text }, { ...preferences, mutedConversations: [] }, undefined, () => window.focus());
    }
  }, []);
  // Call alerts while the tab is open but not looked at. One per ringing call; a missed call replaces it (shared tag).
  const ringingCallAlerts = useRef(new Set<string>());
  const alertCall = useCallback((kind: 'incoming-call' | 'missed-call', roomId: string, senderChecked: boolean): void => {
    const preferences = privacyPreferencesRef.current;
    if (!shouldAlertCall({
      pageVisible: typeof document === 'undefined' || document.visibilityState === 'visible',
      pageFocused: typeof document === 'undefined' || document.hasFocus(),
      // Mute silences messages, not calls (like WhatsApp): a call in a muted chat still rings and still alerts.
      muted: false, notificationsEnabled: preferences.notificationsEnabled,
      permission: typeof Notification === 'undefined' ? 'unsupported' : Notification.permission,
    })) return;
    const sender = notificationSenderName(conversationsRef.current.find((item) => item.roomId === roomId));
    // Clicking brings this tab forward; the call overlay is already on screen while the call rings.
    deliverNotification({ kind, conversationId: roomId, ...(sender ? { sender } : {}), senderChecked },
      { ...preferences, mutedConversations: [] }, undefined, () => window.focus());
  }, []);
  const [isConnected, setIsConnected] = useState<boolean>(false);
  const localCallHistory = useRef(new LocalCallHistory());
  const historyVault = useRef(vault); historyVault.current = vault;
  const lockGate = useRef(createLockGate());
  const [callActive, setCallActive] = useState<boolean>(false);
  const [callStatus, setCallStatus] = useState<string>('');
  const [callDuration, setCallDuration] = useState<number>(0);
  const [callLifecycleState, setCallLifecycleState] = useState<CallLifecycleState>('idle');
  const [isIncomingCall, setIsIncomingCall] = useState<boolean>(false);
  const [callWasOutgoing, setCallWasOutgoing] = useState(false);
  const [callMediaMode, setCallMediaMode] = useState<'audio' | 'video'>('audio');
  const [localCallStream, setLocalCallStream] = useState<MediaStream>();
  const [remoteCallStream, setRemoteCallStream] = useState<MediaStream>();
  const [microphoneMuted, setMicrophoneMutedState] = useState(false);
  const [cameraEnabled, setCameraEnabledState] = useState(false);
  const [callError, setCallError] = useState<string>();
  useEffect(() => { if (callAttemptClearsError(callLifecycleState)) setCallError(undefined); }, [callLifecycleState]);
  const callLifecycleRef = useRef(callLifecycleState); callLifecycleRef.current = callLifecycleState;
  const callActiveRef = useRef(callActive);
  const modernCallIdRef = useRef(modernCallId);
  callActiveRef.current = callActive;
  modernCallIdRef.current = modernCallId;
  modernCallCompositionRef.current = modernCallComposition;
  const activeLegacyCall = useRef<IE2ECall>();
  const callMediaPoll = useRef<ReturnType<typeof setInterval>>();
  useEffect(() => { privacyPreferencesRef.current = privacyPreferences; }, [privacyPreferences]);
  // Chat message decryption happens inside the SDK; only plaintext ever
  // reaches this context. No private key material is held here any more.

  // Initialize chat service (no modifications)
  const initializeChat = useCallback(async () => {
    try {
      const chatInstance = createChatInstance(getRuntimeConfig());
      await chatInstance.init();
      setChat(chatInstance);
      const metadata = await new IndexedDbVaultPersistence().loadMetadata();
      setAccountState(bootAccountState(metadata));
    } catch (err) {
      debugError('Chat initialization failed', err);
      throw err;
    }
  }, []);

  const refreshPermissionStatus = useCallback(async (): Promise<void> => {
    if (!navigator.permissions?.query) return;
    const query = async (name: 'microphone' | 'camera'): Promise<PermissionState | 'unknown'> => {
      try { return (await navigator.permissions.query({ name: name as PermissionName })).state; } catch { return 'unknown'; }
    };
    setPermissionStatus({ microphone: await query('microphone'), camera: await query('camera') });
  }, []);

  useEffect(() => { void refreshPermissionStatus(); }, [refreshPermissionStatus]);

  // Create new channel: asks the server for a room id, then generates the
  // invitation secret entirely on this device (see getLink()). The secret
  // never leaves the browser except via the URL fragment.
  const createNewChannel = useCallback(async (): Promise<InviteInfo> => {
    if (!chat) throw new Error('Chat not initialized');
    try {
      if (modern) {
        await releaseModernCallReceiver(modern);
        await modern.close(false);
      }
      selectedConversation.current = undefined; selectedConnection.current = undefined;
      setModern(null);
      modernCallCompositionRef.current = null;
      modernCallIdRef.current = undefined;
      activeCallRoomIdRef.current = undefined;
      setModernCallComposition(null);
      setModernCallId(undefined);
      setActiveCallRoomId(undefined);
      // The call receiver is gone, so no call can still be active (a stale flag would also pause the idle lock).
      callActiveRef.current = false;
      setCallActive(false);
      setIsIncomingCall(false);
      setCallLifecycleState('idle');
      const linkObj = await chat.getLink();
      return { roomId: linkObj.hash, secret: linkObj.secret, controlCapability: linkObj.controlCapability, link: linkObj.link, absoluteLink: linkObj.absoluteLink };
    } catch (err) {
      debugError('Conversation creation failed', err);
      throw err;
    }
  }, [chat, modern]);

  const openModernVault = async (passphrase: string): Promise<BrowserSecureStorage> => {
    const persistence = new IndexedDbVaultPersistence();
    const vault = new BrowserSecureStorage(persistence);
    lockGate.current.beginUnlock();
    try {
      if (await persistence.loadMetadata()) await vault.unlock(passphrase);
      else await vault.initializeWithPassphrase(passphrase);
    } catch (error) { lockGate.current.cancelUnlock(); throw error; }
    // Another tab locked while the key was being derived: lock again instead of opening.
    if (lockGate.current.finishUnlock()) {
      vault.lock();
      setAccountState('locked');
      window.location.reload();
      throw new Error('Locked from another tab.');
    }
    historyVault.current = vault;
    setVault(vault);
    setProfileDisplayNameState(await readProfileName(vault).catch(() => undefined) ?? 'You');
    setAccountState('ready');
    setSessionError(undefined);
    return vault;
  };

  const ensureModernCallReceiver = async (conversation: ModernConversation, refreshSessionBinding = false): Promise<ModernCallReceiver | undefined> => {
    if (!conversation.hasEstablishedSession()) return undefined;
    const receiverRoomId = callConversationRooms.current.get(conversation);
    if (!receiverRoomId) return undefined;
    const contact = await conversation.getContact();
    if (!contact || contact.verification !== 'verified' || contact.changeStatus !== 'unchanged') return undefined;
    const existing = callReceivers.current.get(conversation);
    if (existing && (!refreshSessionBinding || placingCall.current === conversation)) return existing;
    const pending = callReceiverInstallations.current.get(conversation);
    if (pending) return pending;
    const epoch = callReceiverEpochs.current.get(conversation) ?? 0;
    const receiverVault = historyVault.current;
    const installation = (async (): Promise<ModernCallReceiver> => {
      const composition = await conversation.createAuthenticatedCallComposition(refreshSessionBinding);
      if ((callReceiverEpochs.current.get(conversation) ?? 0) !== epoch || callConversationRooms.current.get(conversation) !== receiverRoomId) {
        throw new Error('Call receiver installation was superseded.');
      }
      // A refresh during a live call returns the same composition (the conversation keeps it): keep its receiver too.
      if (existing && existing.composition === composition) return existing;
      const receiver: ModernCallReceiver = { conversation, composition, stateUnsubscribe: () => undefined, protocolUnsubscribe: () => undefined };
      existing?.stateUnsubscribe();
      existing?.protocolUnsubscribe();
      callReceivers.current.set(conversation, receiver);
      receiver.stateUnsubscribe = composition.onCallUpdate((session) => {
        if ((callReceiverEpochs.current.get(conversation) ?? 0) !== epoch || callReceivers.current.get(conversation) !== receiver || !receiverVault || historyVault.current !== receiverVault || receiverVault.isLocked()) return;
        const terminal = ['rejected', 'cancelled', 'ended', 'expired', 'failed'].includes(session.state);
        const ownsActiveCall = activeCallRoomIdRef.current === session.conversationId && modernCallIdRef.current === session.callId;
        if (session.state === 'ringing' && callActiveRef.current && !ownsActiveCall) {
          void composition.reject(session.callId).catch(() => undefined);
          return;
        }
        // The contact's phone stopped ringing unanswered (it reports that as a failure): show and record it as no answer.
        const noAnswer = session.state === 'failed' && callMediaFailureRef.current !== 'microphone-unavailable' && composition.endedUnanswered?.(session.callId) === true;
        const event = localCallHistory.current.observe(session, { unanswered: noAnswer });
        const { alert: callAlert, closeRinging } = callAlertStep({ callId: session.callId, state: session.state, outcome: event?.callEvent?.outcome, direction: event?.callEvent?.direction }, ringingCallAlerts.current);
        // When this call stops ringing (answered, declined, ended, missed), its ringing alert goes, even with the tab in front.
        if (closeRinging) closeNotifications(notificationTag('incoming-call', session.conversationId));
        // Read the contact fresh: a name may appear only while it is still checked and unchanged.
        if (callAlert) void conversation.getContact().then((contact) => contact?.verification === 'verified' && contact.changeStatus === 'unchanged', () => false)
          .then((senderChecked) => alertCall(callAlert, session.conversationId, senderChecked));
        if (event) {
          void writeMessages(receiverVault, session.conversationId, [event]).then(() => {
            if (historyVault.current !== receiverVault || receiverVault.isLocked()) return;
            setRoomMessages(session.conversationId, current => current.some(item => item.id === event.id) ? current : [...current, event]);
          }).catch(() => undefined);
        }
        // History belongs to an observed authenticated call, even after the
        // local End action has hidden its UI. Keep the display guard separate
        // so a late terminal update cannot clear a different active call.
        if (terminal && !ownsActiveCall) return;
        callActiveRef.current = !terminal;
        const peerIdentityReference = roomStatesRef.current[session.conversationId]?.contactIdentity?.identityId;
        if (terminal) {
          setRoomState(session.conversationId, { call: undefined });
          activeCallRoomIdRef.current = undefined;
          setActiveCallRoomId(current => current === session.conversationId ? undefined : current);
        } else {
          activeCallRoomIdRef.current = session.conversationId;
          setActiveCallRoomId(session.conversationId);
          setRoomState(session.conversationId, { call: { roomId: session.conversationId, callId: session.callId, peerIdentityReference, sessionBinding: session.identityBinding } });
          modernCallCompositionRef.current = composition;
          setModernCallComposition(composition);
          setModernCallId(session.callId);
          modernCallIdRef.current = session.callId;
        }
        setCallMediaMode(session.mediaMode);
        if (session.state === 'inviting') setCallWasOutgoing(true); else if (session.state === 'ringing') setCallWasOutgoing(false);
        const failedMedia = session.state === 'failed' ? callMediaFailureRef.current : undefined;
        setCallLifecycleState(noAnswer ? 'timeout' : failedMedia === 'microphone-unavailable' ? 'media-failed' : session.state === 'inviting' || session.state === 'ringing' ? 'ringing' : session.state === 'accepted' || session.state === 'connecting' || session.state === 'reconnecting' ? 'connecting' : session.state === 'connected' ? 'connected' : session.state === 'rejected' ? 'rejected' : session.state === 'cancelled' ? 'cancelled' : session.state === 'expired' ? 'timeout' : session.state === 'ended' ? 'ended' : 'ice-failed');
        setIsIncomingCall(session.state === 'ringing');
        setCallActive(!terminal);
        setCallStatus(noAnswer ? 'No answer' : failedMedia === 'microphone-unavailable' ? 'Call ended: microphone unavailable' : session.state === 'ringing' ? 'Incoming Call...' : session.state === 'inviting' ? 'Ringing...' : ['accepted', 'connecting'].includes(session.state) ? 'Connecting...' : session.state === 'reconnecting' ? 'Reconnecting...' : session.state === 'connected' ? 'Connected' : terminal ? `Call ${session.state}` : 'Calling...');
        if (terminal) {
          callMediaFailureRef.current = undefined;
          if (callSupportConversation.current === conversation) void callNegotiator.current?.end(session.callId).catch(() => undefined);
          clearCallMedia();
        }
        // K3-203: warm up media, the connection and TURN while the other side rings; the accept then only needs the offer.
        if (session.state === 'inviting' && callSupportConversation.current === conversation) {
          void callNegotiator.current?.prepareOutgoing(session).catch(() => undefined);
        }
        if (session.state === 'accepted' && !locallyAcceptedCalls.current.delete(session.callId)) {
          const negotiator = callSupportConversation.current === conversation ? callNegotiator.current : undefined;
          if (negotiator) void negotiator.prepareOutgoing(session).then(() => negotiator.beginOffer(session.callId).catch(async (error: unknown) => {
            recordCallFailure('caller-offer', error);
            const failure = callSetupFailure(error);
            setCallError(failure.message);
            localCallHistory.current.failed(session.callId);
            await negotiator.end(session.callId).catch(() => undefined);
            setCallLifecycleState(failure.kind);
            setCallStatus(failure.kind === 'verification-required' ? 'Check needed' : failure.kind === 'signaling-failed' ? 'Call negotiation failed' : 'Call media could not start');
          })).catch(async (error: unknown) => {
            recordCallFailure('caller-prepare', error);
            const failure = callSetupFailure(error);
            setCallError(failure.message);
            localCallHistory.current.failed(session.callId);
            await negotiator.end(session.callId).catch(() => undefined);
            setCallLifecycleState(failure.kind);
            setCallStatus(failure.kind === 'verification-required' ? 'Check needed' : failure.kind === 'signaling-failed' ? 'Call negotiation failed' : 'Call media could not start');
          });
        }
      });
      receiver.protocolUnsubscribe = composition.onProtocolIssue((issue) => {
        if ((callReceiverEpochs.current.get(conversation) ?? 0) !== epoch || callReceivers.current.get(conversation) !== receiver) return;
        if (activeCallRoomIdRef.current && activeCallRoomIdRef.current !== receiverRoomId) return;
        setCallError(issue.receivedVersion < issue.requiredVersion
          ? 'This contact needs a newer K3NCRYPT version to call.'
          : 'This call needs a newer K3NCRYPT version.');
      });
      return receiver;
    })();
    callReceiverInstallations.current.set(conversation, installation);
    try { return await installation; }
    finally { if (callReceiverInstallations.current.get(conversation) === installation) callReceiverInstallations.current.delete(conversation); }
  };

  const installModernCallSupport = async (conversation: ModernConversation, refreshSessionBinding = false): Promise<void> => {
    // Composition setup is authenticated but does not request media; capture
    // begins only after the user explicitly accepts or starts a call.
    const receiver = await ensureModernCallReceiver(conversation, refreshSessionBinding);
    if (!receiver) return;
    const receiverRoomId = callConversationRooms.current.get(conversation);
    if (callActiveRef.current && activeCallRoomIdRef.current && activeCallRoomIdRef.current !== receiverRoomId) throw new Error('Another call is already active.');
    if (callSupportConversation.current === conversation && callNegotiator.current && modernCallCompositionRef.current === receiver.composition) return;
    callMediaUnsubscribe.current?.();
    callMediaUnsubscribe.current = null;
    callNegotiator.current?.dispose();
    callNegotiator.current = new ProductionCallNegotiator(receiver.composition, new BrowserCallTransport(), async () => {
      // Read per call, so turning the connection helper on applies to the next call (Calls milestone 3).
      return callConnectionConfig(conversation, getRuntimeConfig().webrtc, privacyPreferencesRef.current, setTurnConfigured);
    });
    modernCallCompositionRef.current = receiver.composition;
    setModernCallComposition(receiver.composition);
    callSupportConversation.current = conversation;
    callMediaUnsubscribe.current = callNegotiator.current.onMediaUpdate((update) => {
      if (update.callId !== modernCallIdRef.current) return;
      setLocalCallStream(update.local);
      if (update.remote) setRemoteCallStream(update.remote);
      if (update.local) setCameraEnabledState(update.local.getVideoTracks().some((track) => track.enabled && track.readyState === 'live'));
      if (update.mediaFailure === 'camera-unavailable') {
        callMediaFailureRef.current = update.mediaFailure;
        setCameraEnabledState(false);
        setCallError('Camera became unavailable. The call continues with video turned off.');
      } else if (update.mediaFailure === 'microphone-unavailable') {
        callMediaFailureRef.current = update.mediaFailure;
        setCallError('The microphone became unavailable. The call ended to stop media safely.');
      }
      if (update.state === 'connected') { callWake.current.settle(); localCallHistory.current.connected(update.callId); setCallLifecycleState('connected'); setCallStatus('Connected'); }
      if (update.state === 'reconnecting') { setCallLifecycleState('connecting'); setCallStatus('Reconnecting...'); }
      if (update.state === 'failed') { setCallLifecycleState('ice-failed'); setCallStatus('Connection Failed'); }
    });
  };

  const releaseModernCallReceiver = async (conversation: ModernConversation): Promise<void> => {
    callReceiverEpochs.current.set(conversation, (callReceiverEpochs.current.get(conversation) ?? 0) + 1);
    const receiver = callReceivers.current.get(conversation);
    receiver?.stateUnsubscribe();
    receiver?.protocolUnsubscribe();
    callReceivers.current.delete(conversation);
    if (callSupportConversation.current !== conversation) return;
    callMediaUnsubscribe.current?.();
    callMediaUnsubscribe.current = null;
    await callNegotiator.current?.dispose();
    callNegotiator.current = undefined;
    callSupportConversation.current = null;
    modernCallCompositionRef.current = null;
    setModernCallComposition(null);
  };

  const activeModernCall = useCallback(() => {
    const roomId = activeCallRoomIdRef.current;
    if (!roomId) return undefined;
    const conversation = roomStatesRef.current[roomId]?.conversation;
    return conversation ? { roomId, conversation, receiver: callReceivers.current.get(conversation), callId: modernCallIdRef.current } : undefined;
  }, []);

  const shareProfile = async (conversation: ModernConversation, storage: BrowserSecureStorage, fingerprint?: string): Promise<void> => {
    if (!fingerprint || !conversation.hasEstablishedSession() || conversation.getSessionHealth() !== 'healthy') return;
    const contact = await conversation.getContact();
    const profile = await readLocalProfile(storage);
    if (!profile || !contact || contact.changeStatus !== 'unchanged' || sentProfiles.current.get(conversation) === profile.revision) return;
    sentProfiles.current.set(conversation, profile.revision);
    try {
      await conversation.sendWithReceipt(encodeProfileMessage({ version: 1, ...profile, identityFingerprint: fingerprint }));
      if (!callActiveRef.current && selectedConversation.current === conversation) await installModernCallSupport(conversation, true);
    }
    catch { sentProfiles.current.delete(conversation); }
  };

  const refreshConversations = async (storage: BrowserSecureStorage, checkRoom = false) => {
    const generation = ++conversationIndexGeneration.current;
    let descriptors: ConversationDescriptor[];
    try { descriptors = await readConversationDescriptors(storage); }
    catch { descriptors = conversationsRef.current; }
    const index = await readConversationIndex(storage, descriptors, checkRoom ? probeConversationRoom : undefined);
    // Presentation only; canonical registry reads apply recovery-reset semantics
    // without modifying trust. A saved descriptor/name is never verification.
    const registry = new ContactIdentityRegistry(storage);
    const verification: typeof savedContactVerification = {};
    for (const descriptor of descriptors) {
      verification[descriptor.roomId] = 'unknown';
      if (!descriptor.remoteAddress || !descriptor.remoteIdentityCommitment) continue;
      const contact = await registry.get(descriptor.remoteAddress, false).catch(() => undefined);
      if (contact?.contactId !== descriptor.remoteAddress || contact.identityId !== descriptor.remoteIdentityCommitment) continue;
      verification[descriptor.roomId] = contact.changeStatus !== 'unchanged' ? 'review-required' : contact.verification;
    }
    for (const item of index.conversations) {
      const expiresAt = Number.isSafeInteger(item.signedInvitation?.expiresAt) ? item.signedInvitation!.expiresAt : item.pendingInvitationExpiresAt ?? invitationExpiryLookups.current.get(item.roomId) ?? undefined;
      if (item.relationship === 'invitation' && expiresAt !== undefined) item.pendingInvitationExpiresAt = expiresAt;
    }
    if (generation === conversationIndexGeneration.current && !storage.isLocked()) {
      setConversations(index.conversations);
      // A local list edit cannot undo an already observed server expiry/removal.
      setUnavailableConversations(current => [...index.unavailable, ...current.filter(item => item.roomId && item.code && authoritativeTerminal(item.code) && descriptors.some(saved => saved.roomId === item.roomId) && !index.unavailable.some(next => next.roomId === item.roomId))]);
      setSavedConversations(descriptors); setSavedContactVerification(verification);
    }
    // Expiry labels are optional network enrichment, never a prerequisite for local chats.
    // Keep the existing serial bound and do not reconnect/authorize from this result.
    void enrichInvitationExpiries(index.conversations, invitationExpiryLookups.current,
      probeInvitationExpiry, () => generation === conversationIndexGeneration.current && !storage.isLocked(),
      (roomId, expiresAt) => setConversations(current => current.map(item =>
        item.roomId === roomId && item.relationship === 'invitation' && !item.remoteAddress
          ? { ...item, pendingInvitationExpiresAt: expiresAt } : item)));
    if (checkRoom) setOrphanedConversationRecords(await diagnoseOrphanedConversationRecords(storage).catch(() => ({ roomIds: [], truncated: false, available: false })));
    return index;
  };

  const modernProjection = { setCallError, setChannelHash, setContactIdentity, setDeviceLifecycleState, setIsConnected, setModern, setModernCallComposition, setModernCallId, setOwnFingerprint, setPendingDeviceApproval, setPendingDeviceEnrollment, setProtocolMode, setSessionError, setSessionHealth, setSyncStatus, setUserId };
  const muxEligible = async (secureVault: BrowserSecureStorage, descriptor: ConversationDescriptor, sendJoinIntroduction = false): Promise<boolean> => {
    if (!MUX_STAGE1_ENABLED || sendJoinIntroduction || descriptor.relationship !== 'accepted' || !descriptor.remoteAddress || !descriptor.remoteIdentityCommitment) return false;
    const [contact, mode] = await Promise.all([
      new ContactIdentityRegistry(secureVault).get(descriptor.remoteAddress),
      new ConversationModeStore(secureVault).read(descriptor.roomId),
    ]);
    return Boolean(contact && contact.contactId === descriptor.remoteAddress && contact.identityId === descriptor.remoteIdentityCommitment &&
      contact.verification === 'verified' && contact.changeStatus === 'unchanged' && mode?.sessionId &&
      (!mode.remoteAddress || mode.remoteAddress === descriptor.remoteAddress));
  };

  const resolveModern = async (secureVault: BrowserSecureStorage, descriptor: ConversationDescriptor, sendJoinIntroduction = false, operationId?: number, background = false, createInvitation = false): Promise<ModernConnectionDetails> => {
    // A click can queue behind unlock restoration before React projects channelHash.
    // Recheck inside the serialized operation; a second actor would compete for
    // the already selected room's crypto lock. No trust or room binding is inferred.
    const current = selectedConnection.current;
    if (!background && !sendJoinIntroduction && !createInvitation && current?.roomId === descriptor.roomId && current.capability === descriptor.controlCapability && current.conversation === selectedConversation.current && !muxConversations.current.has(current.conversation)) {
      if (operationId !== undefined && conversationOpenGeneration.current !== operationId) throw new Error('Conversation open was superseded.');
      const contact = await current.conversation.getContact();
      if ((!descriptor.remoteAddress || contact?.contactId === descriptor.remoteAddress) && (!descriptor.remoteIdentityCommitment || contact?.identityId === descriptor.remoteIdentityCommitment) && !await muxEligible(secureVault, descriptor)) {
        const failure = await conversationEligibility(secureVault, descriptor);
        if (failure) throw conversationFailure(failure);
        if (operationId !== undefined && conversationOpenGeneration.current !== operationId) throw new Error('Conversation open was superseded.');
        setRoomState(descriptor.roomId, { conversation: current.conversation, connection: current.conversation.hasEstablishedSession() ? 'connected' : 'pending', contactIdentity: contact });
        modernProjection.setChannelHash(descriptor.roomId); modernProjection.setModern(current.conversation); modernProjection.setProtocolMode('modern');
        return current.details;
      }
    }
    if (!background && muxRoomIds.current.has(descriptor.roomId)) {
      // The completed connection is synchronous; React's room projection may
      // still be from the render preceding an unlock/click queued operation.
      const selected = current?.roomId === descriptor.roomId && current.capability === descriptor.controlCapability && current.conversation === selectedConversation.current && muxConversations.current.has(current.conversation) ? current.conversation : undefined;
      const existing = selected ?? roomStatesRef.current[descriptor.roomId]?.conversation;
      const details = muxDetails.current.get(descriptor.roomId);
      if (existing && details && await muxEligible(secureVault, descriptor, sendJoinIntroduction)) {
        const prepared = await commitPreparedSelection(async () => ({
          history: await readMessages(secureVault, descriptor.roomId),
          lifecycle: await existing.getDeviceLifecycleState(),
          trust: await existing.getDeviceTrust(),
          contact: await existing.getContact(),
        }), () => !secureVault.isLocked() && historyVault.current === secureVault &&
          (operationId === undefined || conversationOpenGeneration.current === operationId) &&
          muxRoomIds.current.has(descriptor.roomId) && muxDetails.current.get(descriptor.roomId) === details,
        ({ history, lifecycle, trust, contact }) => {
          callConversationRooms.current.set(existing, descriptor.roomId);
          selectedConversation.current = existing;
          setRoomState(descriptor.roomId, { conversation: existing, connection: 'connected', contactIdentity: contact });
          setRoomMessages(descriptor.roomId, history);
          modernProjection.setModern(existing); modernProjection.setChannelHash(descriptor.roomId); modernProjection.setProtocolMode('modern'); modernProjection.setOwnFingerprint(details.ownFingerprint); modernProjection.setUserId(details.ownAddress);
          modernProjection.setContactIdentity(contact); modernProjection.setDeviceLifecycleState(lifecycle);
          const health = existing.getSessionHealth();
          modernProjection.setSessionHealth(health); modernProjection.setSyncStatus(health !== 'healthy' ? 'blocked' : trust === 'trusted' ? 'ready' : 'blocked'); modernProjection.setIsConnected(true);
          if (!callActiveRef.current) {
            modernCallCompositionRef.current = null;
            modernCallIdRef.current = undefined;
            activeCallRoomIdRef.current = undefined;
            modernProjection.setModernCallComposition(null); modernProjection.setModernCallId(undefined);
            setActiveCallRoomId(undefined);
          }
        });
        const restored = prepared.contact;
        if (existing.hasEstablishedSession() && restored?.verification === 'verified' && restored.changeStatus === 'unchanged') await ensureModernCallReceiver(existing);
        return details;
      }
      if (existing) await existing.close(false).catch(() => undefined);
      if (existing === selectedConnection.current?.conversation) selectedConnection.current = undefined;
      muxRoomIds.current.delete(descriptor.roomId); muxDetails.current.delete(descriptor.roomId);
      if (existing) muxConversations.current.delete(existing);
      setRoomState(descriptor.roomId, { conversation: undefined, connection: 'saved' });
    }
    conversationOpenStage('candidate-started');
    await readMessages(secureVault, descriptor.roomId).catch(error => {
      const code = classifySafeDiagnostic('conversation-open', error);
      throw conversationFailure(code === 'UNKNOWN_SAFE_FAILURE' ? 'CONVERSATION_STORAGE_UNAVAILABLE' : code);
    });
    conversationOpenStage('history-loaded');
    const useMux = await muxEligible(secureVault, descriptor, sendJoinIntroduction);
    const manager = useMux ? (muxConnection.current ??= new MultiplexedRelayConnection()).forRoom(descriptor.roomId, descriptor.remoteAddress!) : undefined;
    const conversation = new ModernConversation(secureVault, loadVodozemacBindings, manager);
    callConversationRooms.current.set(conversation, descriptor.roomId);
    if (useMux) { muxRoomIds.current.add(descriptor.roomId); muxConversations.current.add(conversation); }
    setRoomState(descriptor.roomId, { conversation, connection: 'connecting' });
    const setCallError: typeof modernProjection.setCallError = value => { if (selectedConversation.current === conversation) modernProjection.setCallError(value); };
    const setChannelHash: typeof modernProjection.setChannelHash = value => { if (selectedConversation.current === conversation) modernProjection.setChannelHash(value); };
    const setContactIdentity: typeof modernProjection.setContactIdentity = value => { if (selectedConversation.current === conversation) modernProjection.setContactIdentity(value); };
    const setDeviceLifecycleState: typeof modernProjection.setDeviceLifecycleState = value => { if (selectedConversation.current === conversation) modernProjection.setDeviceLifecycleState(value); };
    const setIsConnected: typeof modernProjection.setIsConnected = value => { if (selectedConversation.current === conversation) modernProjection.setIsConnected(value); };
    const setMessages = (value: Message[] | ((current: Message[]) => Message[])) => setRoomMessages(descriptor.roomId, value);
    const setModern: typeof modernProjection.setModern = value => { if (selectedConversation.current === conversation) modernProjection.setModern(value); };
    const setModernCallComposition: typeof modernProjection.setModernCallComposition = value => { if (selectedConversation.current === conversation) modernProjection.setModernCallComposition(value); };
    const setModernCallId: typeof modernProjection.setModernCallId = value => { if (selectedConversation.current === conversation) modernProjection.setModernCallId(value); };
    const setOwnFingerprint: typeof modernProjection.setOwnFingerprint = value => { if (selectedConversation.current === conversation) modernProjection.setOwnFingerprint(value); };
    const setPendingDeviceApproval: typeof modernProjection.setPendingDeviceApproval = value => { if (selectedConversation.current === conversation) modernProjection.setPendingDeviceApproval(value); };
    const setPendingDeviceEnrollment: typeof modernProjection.setPendingDeviceEnrollment = value => { if (selectedConversation.current === conversation) modernProjection.setPendingDeviceEnrollment(value); };
    const setProtocolMode: typeof modernProjection.setProtocolMode = value => { if (selectedConversation.current === conversation) modernProjection.setProtocolMode(value); };
    const setSessionError: typeof modernProjection.setSessionError = value => { if (selectedConversation.current === conversation) modernProjection.setSessionError(value); };
    const setSessionHealth: typeof modernProjection.setSessionHealth = value => { if (selectedConversation.current === conversation) modernProjection.setSessionHealth(value); };
    const setSyncStatus: typeof modernProjection.setSyncStatus = value => { if (selectedConversation.current === conversation) modernProjection.setSyncStatus(value); };
    const setUserId: typeof modernProjection.setUserId = value => { if (selectedConversation.current === conversation) modernProjection.setUserId(value); };
    let profileFingerprint: string | undefined;
    let receivedPeerProfile = false;
    const scheduleProfile = () => { window.setTimeout(() => { void shareProfile(conversation, secureVault, profileFingerprint).catch(() => undefined); }, 0); };
    // K3-307: the automatic repair shows one quiet note in this chat; checked status is untouched.
    conversation.onSessionRepaired(() => {
      setSessionNotes((current) => ({ ...current, [descriptor.roomId]: 'renewed' }));
      // A call set up on the replaced session can no longer open signals: bind it to the fresh one.
      void (async () => {
        const contact = await conversation.getContact();
        if (callActiveRef.current || !conversation.hasEstablishedSession() || contact?.verification !== 'verified' || contact.changeStatus !== 'unchanged') return;
        if (selectedConversation.current === conversation) await installModernCallSupport(conversation, true);
        else await ensureModernCallReceiver(conversation, true);
      })().catch(() => undefined);
    });
    // K3-308: a repair is wanted but the contact's app cannot answer one, or (K3-304) nobody answered for 7 days.
    conversation.onSessionRepairNotice((notice) => setSessionNotes((current) => notice === undefined && (current[descriptor.roomId] ?? 'renewed') === 'renewed'
      ? current : { ...current, [descriptor.roomId]: notice }));
    conversation.setResendSource({
      history: () => readResendableMessages(secureVault, descriptor.roomId),
      onDropped: () => { sentProfiles.current.delete(conversation); scheduleProfile(); },
    });
    conversation.onSessionHealthUpdate((health) => {
      if (selectedConversation.current !== conversation) return;
      setSessionHealth(health);
      setSessionError(health === 'healthy' ? undefined : health === 'renewal-pending'
        ? 'Verified renewal is waiting for an encrypted message to be accepted by your contact.'
        : 'This conversation’s encrypted session is missing. Saved identity, trust, and history remain available.');
      if (health === 'healthy') {
        void conversation.getDeviceTrust().then((trust) => setSyncStatus(trust === 'trusted' ? 'ready' : 'blocked'))
          .catch(() => setSyncStatus('blocked'));
        void installModernCallSupport(conversation).catch(() => setCallError('Call signaling is unavailable for this saved contact.'));
      }
    });
    conversation.onDeliveryUpdate((clientId, state) => {
      if (state === 'stored') storedDeliveries.current.add(clientId);
      if (state === 'accepted') { acceptedDeliveries.current.add(clientId); storedDeliveries.current.delete(clientId); }
      else if (state === 'rejected') rejectedDeliveries.current.add(clientId);
      testOnlyMessageFlow(clientId, descriptor.roomId, 'sender-delivery-status', state);
      setMessages((current) => current.map((message) => message.id !== clientId ? message : state === 'stored'
        ? { ...message, relayAccepted: true }
        : { ...message, delivery: state === 'accepted' ? 'accepted' : state === 'held' ? 'held' : 'failed' }));
      if (state === 'accepted' || state === 'rejected') {
        void (async () => {
          const latest = (await readConversationDescriptors(secureVault)).find(item => item.roomId === descriptor.roomId);
          if (!latest || latest.bootstrapState === 'ESTABLISHED') return;
          const nextState = state === 'accepted' ? 'ESTABLISHED' as const : 'FAILED_OR_UNSUPPORTED' as const;
          await updateConversationDescriptor(secureVault, descriptor.roomId, { bootstrapState: nextState, ...(state === 'accepted' ? { relationship: 'accepted' as const } : {}) });
          setRoomState(descriptor.roomId, { connection: state === 'accepted' ? 'connected' : 'pending' });
          await refreshConversations(secureVault);
          if (selectedConversation.current === conversation && state === 'accepted') setIsConnected(true);
        })().catch(error => {
          const code = classifySafeDiagnostic('conversation-open', error);
          setUnavailableConversations(current => [...current.filter(item => item.roomId !== descriptor.roomId), conversationDiagnostic(descriptor, code)]);
          setSessionError('Conversation metadata could not be saved safely. Reopen the conversation to retry; existing encrypted records are preserved.');
        });
      }
    });
    try {
      conversationOpenStage('candidate-connect-started');
      const details = await conversation.connect(descriptor.roomId, descriptor.controlCapability, descriptor.remoteAddress, descriptor.remoteIdentityCommitment, async (text, envelopeId) => {
        if (text.startsWith(PROFILE_PREFIX)) {
          const peer = await conversation.getContact();
          const updates = await prepareProfileAcceptance(secureVault, descriptor.roomId, text, peer?.changeStatus === 'unchanged' ? peer.identityId : undefined);
          return { updates, afterCommit: async () => {
            // The first encrypted frame may establish the route in this same commit.
            // Reply once after that binding exists, so a peer whose initial profile
            // arrived before its contact record can safely republish it.
            const bound = await conversation.getContact();
            const profile = decodeProfileMessage(text);
            if (!receivedPeerProfile && profile && bound?.changeStatus === 'unchanged' && profile.identityFingerprint === bound.identityId) {
              receivedPeerProfile = true; sentProfiles.current.delete(conversation);
            }
            await refreshConversations(secureVault); scheduleProfile();
          } };
        }
        const message = { ...displayMessage('contact', text, 'received'), id: envelopeId };
        const historyUpdate = await prepareMessageAcceptance(secureVault, descriptor.roomId, message);
        return {
          updates: [historyUpdate],
          afterCommit: async () => {
            setMessages((previous) => previous.some((item) => item.id === envelopeId) ? previous : [...previous, message]);
            if (message.text.startsWith('k3ncrypt-file-')) setRoomState(descriptor.roomId, { fileReferences: [...new Set([...(roomStatesRef.current[descriptor.roomId]?.fileReferences ?? []), message.text])] });
            const sender = await conversation.getContact().catch(() => undefined);
            alertIncomingMessage(descriptor.roomId, message.text, sender?.verification === 'verified' && sender.changeStatus === 'unchanged');
            if (selectedConversation.current === conversation && conversation.hasEstablishedSession()) {
              const contact = await conversation.getContact();
              if (!callActiveRef.current && contact?.verification === 'verified' && contact.changeStatus === 'unchanged') {
                await installModernCallSupport(conversation, true).catch(() => setCallError('Call signaling is unavailable for this saved contact.'));
              }
            }
          }
        };
      }, async (contact) => {
        setRoomState(descriptor.roomId, { contactIdentity: contact });
        setContactIdentity(contact);
        scheduleProfile();
        if (contact.verification !== 'verified' || contact.changeStatus !== 'unchanged') {
          if (callActiveRef.current && activeCallRoomIdRef.current === descriptor.roomId) {
            await verificationTerminationRef.current();
          } else {
            await releaseModernCallReceiver(conversation);
            if (selectedConversation.current === conversation) {
              modernCallIdRef.current = undefined;
              activeCallRoomIdRef.current = undefined;
              modernCallCompositionRef.current = null;
              setModernCallComposition(null);
              setActiveCallRoomId(undefined);
              setModernCallId(undefined);
            }
          }
        }
        if (contact.contactId && (!descriptor.remoteAddress || descriptor.remoteAddress !== contact.contactId || descriptor.remoteIdentityCommitment !== contact.identityId)) {
          await updateConversationDescriptor(secureVault, descriptor.roomId, {
            relationship: conversation.hasEstablishedSession() ? 'accepted' : 'invitation',
            remoteAddress: contact.contactId,
            remoteIdentityCommitment: contact.identityId,
          });
          await refreshConversations(secureVault);
        }
        if (selectedConversation.current === conversation && !await conversationEligibility(secureVault, (await readConversationDescriptors(secureVault)).find(item => item.roomId === descriptor.roomId))) {
          setChannelHash(descriptor.roomId); setRoomMessages(descriptor.roomId, await readMessages(secureVault, descriptor.roomId));
        }
      }, (event: DeviceControlEvent) => {
        if (event.type === 'enrollment-request') setPendingDeviceEnrollment(event.payload as EnrollmentRequest);
        if (event.type === 'enrollment-approval') setPendingDeviceApproval(event.payload as EnrollmentApprovalPacket);
      }, { sendJoinIntroduction, ...(descriptor.signedInvitation ? { invitation: descriptor.signedInvitation } : {}), ...(createInvitation ? { createInvitation: true } : {}) });
      conversationOpenStage('session-connected');
      const restoredContact = await conversation.getContact();
      const lifecycle = await conversation.getDeviceLifecycleState();
      const trust = await conversation.getDeviceTrust();
      const storedBootstrapState = await conversation.getBootstrapState();
      const bootstrapState = storedBootstrapState ?? descriptor.bootstrapState;
      const established = conversation.hasEstablishedSession() && conversation.getSessionHealth() !== 'unhealthy' && (!bootstrapState || bootstrapState === 'ESTABLISHED');
      if (descriptor.remoteAddress && !established) {
        const state = bootstrapState;
        if (!state) throw conversationFailure('CONVERSATION_SESSION_MISSING');
        await updateConversationDescriptor(secureVault, descriptor.roomId, { bootstrapState: state });
      } else if (established && descriptor.remoteAddress && (descriptor.bootstrapState !== 'ESTABLISHED' || descriptor.relationship !== 'accepted')) {
        await updateConversationDescriptor(secureVault, descriptor.roomId, { bootstrapState: 'ESTABLISHED', relationship: 'accepted' });
      }
      const heldClientIds = new Set(await conversation.heldNotSentSecurelyClientIds());
      const finalHistory = (await readMessages(secureVault, descriptor.roomId)).map(message =>
        heldClientIds.has(message.id) && message.type === 'sent' ? { ...message, delivery: 'held' as const } : message);
      if (heldClientIds.size > 0) await writeMessages(secureVault, descriptor.roomId, finalHistory);
      if (operationId !== undefined && conversationOpenGeneration.current !== operationId) throw new Error('Conversation open was superseded.');
      const previous = selectedConversation.current;
      if (!background) selectedConversation.current = conversation;
      setRoomState(descriptor.roomId, { conversation, connection: established || !descriptor.remoteAddress ? 'connected' : 'pending', contactIdentity: restoredContact });
      setRoomMessages(descriptor.roomId, current => {
        const merged = new Map(finalHistory.map(message => [message.id, message]));
        current.forEach(message => {
          const restored = merged.get(message.id);
          merged.set(message.id, restored?.delivery === 'held' && message.delivery !== 'accepted' ? restored : message);
        });
        return [...merged.values()].sort((left, right) => left.timestamp.getTime() - right.timestamp.getTime());
      });
      profileFingerprint = details.ownFingerprint;
      const restoredSessionHealth = conversation.getSessionHealth();
      if (useMux) muxDetails.current.set(descriptor.roomId, details);
      if (!background) {
        setCallError(undefined);
        setModern(conversation);
        setSessionHealth(restoredSessionHealth);
        if (!callActiveRef.current) {
          modernCallCompositionRef.current = null;
          modernCallIdRef.current = undefined;
          activeCallRoomIdRef.current = undefined;
          setModernCallComposition(null);
          setModernCallId(undefined);
          setActiveCallRoomId(undefined);
        }
        setProtocolMode('modern');
        setChannelHash(descriptor.roomId);
        // Read the final durable contact after mailbox replay so this projection
        // cannot overwrite a first-message identity update with an earlier snapshot.
        setContactIdentity(restoredContact);
        setOwnFingerprint(details.ownFingerprint);
        setUserId(details.ownAddress);
        setDeviceLifecycleState(lifecycle);
        setIsConnected(established || !descriptor.remoteAddress);
        setSyncStatus(!established ? 'blocked' : restoredSessionHealth !== 'healthy' ? 'blocked' : trust === 'trusted' ? 'ready' : 'blocked');
        setSessionError(!established
          ? bootstrapState === 'FAILED_OR_UNSUPPORTED' ? 'This invitation cannot safely establish a contact. Ask them to create and share a current invitation.' : 'Waiting for the contact to accept this encrypted introduction. Messaging and calls are not ready yet.'
          : restoredSessionHealth === 'unhealthy'
          ? 'This conversation’s encrypted session is missing. Your identity, verification, and saved messages remain available; sending and calls are paused until verified renewal.'
          : restoredSessionHealth === 'renewal-pending' ? 'Verified renewal awaits accepted encrypted delivery.' : undefined);
      }
      if (!background && previous && previous !== conversation) {
        const previousRoomId = Object.values(roomStatesRef.current).find(item => item.conversation === previous)?.roomId;
        if (!muxConversations.current.has(previous)) {
          await releaseModernCallReceiver(previous);
          if (previousRoomId) setRoomState(previousRoomId, { conversation: undefined, connection: 'saved' });
          void previous.close(false).catch(() => undefined);
        }
      }
      scheduleProfile();
      if (!background && !useMux && restoredContact?.verification === 'verified' && restoredContact.changeStatus === 'unchanged' && conversation.hasEstablishedSession()) {
        await installModernCallSupport(conversation).catch(() => setCallError('Call signaling is unavailable for this saved contact.'));
      } else if (useMux && established && restoredContact?.verification === 'verified' && restoredContact.changeStatus === 'unchanged') {
        await ensureModernCallReceiver(conversation).catch(() => undefined);
      }
      return details;
    } catch (error) {
      if (useMux) { muxRoomIds.current.delete(descriptor.roomId); muxDetails.current.delete(descriptor.roomId); muxConversations.current.delete(conversation); }
      await releaseModernCallReceiver(conversation);
      await conversation.close(false).catch(() => undefined);
      const code = classifySafeDiagnostic('conversation-open', error);
      setRoomState(descriptor.roomId, { conversation: undefined, connection: authoritativeTerminal(code) ? 'failed' : 'disconnected' });
      throw conversationFailure(code === 'UNKNOWN_SAFE_FAILURE' ? 'CONVERSATION_RESTORE_FAILED' : code);
    }
  };
  const connectModern = (storage: BrowserSecureStorage, descriptor: ConversationDescriptor, introduce = false, operationId?: number, background = false, createInvitation = false) =>
    selections.current.run(async () => {
      const details = await resolveModern(storage, descriptor, introduce, operationId, background, createInvitation);
      if (!background && selectedConversation.current) selectedConnection.current = { roomId: descriptor.roomId, capability: descriptor.controlCapability, conversation: selectedConversation.current, details };
      if (!background && muxRoomIds.current.has(descriptor.roomId)) {
        const saved = await readConversationDescriptors(storage);
        for (const candidate of saved) {
          if (candidate.roomId === descriptor.roomId || muxRoomIds.current.has(candidate.roomId) || !await muxEligible(storage, candidate)) continue;
          try { await resolveModern(storage, candidate, false, undefined, true); }
          catch { /* One revoked or unavailable room cannot stop other room subscriptions. */ }
        }
      }
      return details;
    }, async () => undefined);

  useEffect(() => {
    if (!MUX_STAGE1_ENABLED) return;
    const diagnostics = globalThis as typeof globalThis & { __K3NCRYPT_TEST_ONLY_DIAGNOSTICS__?: boolean };
    const target = window as Window & {
      __K3NCRYPT_MUX_SNAPSHOT__?: () => ReturnType<MultiplexedRelayConnection['testOnlySnapshot']> | undefined;
      __K3NCRYPT_MUX_ROOM_BINDINGS__?: () => ReturnType<MultiplexedRelayConnection['testOnlyRoomBindings']> | undefined;
      __K3NCRYPT_MUX_REPLAY_ROOM__?: (roomId: string) => Promise<void>;
      __K3NCRYPT_MUX_RECONNECT__?: () => Promise<void>;
      __K3NCRYPT_MUX_UNSUBSCRIBE_ROOM__?: (roomId: string) => Promise<void>;
      __K3NCRYPT_MUX_RESUBSCRIBE_ROOM__?: (roomId: string) => Promise<void>;
      __K3NCRYPT_MUX_REPLAY_LAST_PROOF__?: () => Promise<boolean>;
      __K3NCRYPT_MUX_FORGED_ACK__?: (payload: Record<string, unknown>) => void;
      __K3NCRYPT_ACTIVE_ROOM_TRANSPORT__?: () => ReturnType<ModernConversation['testOnlyTransportKind']> | undefined;
      __K3NCRYPT_ACTIVE_ROOM_V1_PEER__?: () => boolean | undefined;
    };
    if (diagnostics.__K3NCRYPT_TEST_ONLY_DIAGNOSTICS__ === true) {
      target.__K3NCRYPT_MUX_SNAPSHOT__ = () => muxConnection.current?.testOnlySnapshot();
      target.__K3NCRYPT_MUX_ROOM_BINDINGS__ = () => muxConnection.current?.testOnlyRoomBindings();
      target.__K3NCRYPT_MUX_REPLAY_ROOM__ = roomId => muxConnection.current!.testOnlyReplayRoom(roomId);
      target.__K3NCRYPT_MUX_RECONNECT__ = () => muxConnection.current!.testOnlyReconnect();
      target.__K3NCRYPT_MUX_UNSUBSCRIBE_ROOM__ = roomId => muxConnection.current!.testOnlyUnsubscribeRoom(roomId);
      target.__K3NCRYPT_MUX_RESUBSCRIBE_ROOM__ = roomId => muxConnection.current!.testOnlyResubscribeRoom(roomId);
      target.__K3NCRYPT_MUX_REPLAY_LAST_PROOF__ = () => muxConnection.current!.testOnlyReplayLastMessageProof();
      target.__K3NCRYPT_MUX_FORGED_ACK__ = payload => muxConnection.current!.testOnlyEmitForgedAck(payload);
      target.__K3NCRYPT_ACTIVE_ROOM_TRANSPORT__ = () => selectedConversation.current?.testOnlyTransportKind();
      target.__K3NCRYPT_ACTIVE_ROOM_V1_PEER__ = () => selectedConversation.current?.testOnlyPeerSupportsRoomMessageV1();
    }
    return () => {
      delete target.__K3NCRYPT_MUX_SNAPSHOT__; delete target.__K3NCRYPT_MUX_ROOM_BINDINGS__;
      delete target.__K3NCRYPT_MUX_REPLAY_ROOM__; delete target.__K3NCRYPT_MUX_RECONNECT__;
      delete target.__K3NCRYPT_MUX_UNSUBSCRIBE_ROOM__; delete target.__K3NCRYPT_MUX_RESUBSCRIBE_ROOM__;
      delete target.__K3NCRYPT_MUX_REPLAY_LAST_PROOF__;
      delete target.__K3NCRYPT_MUX_FORGED_ACK__; delete target.__K3NCRYPT_ACTIVE_ROOM_TRANSPORT__;
      delete target.__K3NCRYPT_ACTIVE_ROOM_V1_PEER__;
    };
  }, []);

  useEffect(() => {
    const diagnostics = globalThis as typeof globalThis & { __K3NCRYPT_TEST_ONLY_DIAGNOSTICS__?: boolean };
    const target = window as Window & {
      __K3NCRYPT_ACTIVE_CRYPTO_DIAGNOSTICS__?: () => Promise<{
        inboundEvents: Array<{ stage: string; failureCategory?: string }>;
        inboundFailureCategory?: string;
        connectionFailureCategory?: string;
        selectedRoom?: string;
        activeMessageMetadata?: Array<{ id: string; type: string; delivery?: string; textLength: number }>;
      }>;
      __K3NCRYPT_TEST_ROOM_LIFECYCLE__?: () => Promise<{
        selectedRoom?: string;
        selectedConversationRoom?: string;
        selectedTransportRoom?: string;
        sessionEstablished?: boolean;
        bootstrapState?: string;
        descriptors: Array<{ roomId: string; label: string; contactName?: string; relationship?: string; bootstrapState?: string; signedInvitationRoom?: string; invitationId?: string; hasSessionMode: boolean }>;
      }>;
    };
    if (diagnostics.__K3NCRYPT_TEST_ONLY_DIAGNOSTICS__ === true) {
      target.__K3NCRYPT_ACTIVE_CRYPTO_DIAGNOSTICS__ = async () => {
        const snapshot = await selectedConversation.current?.testOnlyCryptoSnapshot();
        return {
          inboundEvents: snapshot?.inboundEvents.map(({ stage, failureCategory }) => ({ stage, ...(failureCategory ? { failureCategory } : {}) })) ?? [],
          ...(snapshot?.inboundFailureCategory ? { inboundFailureCategory: snapshot.inboundFailureCategory } : {}),
          ...(snapshot?.connectionFailureCategory ? { connectionFailureCategory: snapshot.connectionFailureCategory } : {}),
          selectedRoom: channelHash,
          activeMessageMetadata: (joinedMessages ?? []).map(message => ({ id: message.id, type: message.type, ...(message.delivery ? { delivery: message.delivery } : {}), textLength: message.text.length })),
        };
      };
      target.__K3NCRYPT_TEST_ROOM_LIFECYCLE__ = async () => {
        const descriptors = vault ? await readConversationDescriptors(vault) : [];
        const modeStore = vault ? new ConversationModeStore(vault) : undefined;
        const current = await selectedConversation.current?.testOnlyCryptoSnapshot();
        return {
          selectedRoom: channelHash,
          ...(current?.conversationId ? { selectedConversationRoom: current.conversationId } : {}),
          ...(current?.roomTransportId ? { selectedTransportRoom: current.roomTransportId } : {}),
          ...(current ? { sessionEstablished: current.sessionEstablished, ...(current.bootstrapState ? { bootstrapState: current.bootstrapState } : {}) } : {}),
          descriptors: await Promise.all(descriptors.map(async descriptor => ({
            roomId: descriptor.roomId,
            label: descriptor.label,
            ...(descriptor.remoteDisplayName ? { contactName: descriptor.remoteDisplayName } : {}),
            ...(descriptor.relationship ? { relationship: descriptor.relationship } : {}),
            ...(descriptor.bootstrapState ? { bootstrapState: descriptor.bootstrapState } : {}),
            ...(descriptor.signedInvitation ? { signedInvitationRoom: descriptor.signedInvitation.roomId, invitationId: descriptor.signedInvitation.invitationId } : {}),
            hasSessionMode: Boolean(await modeStore?.read(descriptor.roomId).catch(() => undefined)),
          }))),
        };
      };
    }
    return () => { delete target.__K3NCRYPT_ACTIVE_CRYPTO_DIAGNOSTICS__; delete target.__K3NCRYPT_TEST_ROOM_LIFECYCLE__; };
  }, [channelHash, joinedMessages, vault]);

  useEffect(() => {
    // Only the joined room's own list, and never a waiting "Sending…" placeholder (those live in memory only).
    const history = joinedMessages?.filter((message) => !isQueuedSendId(message.id));
    const roomId = channelHash;
    if (roomId && history) {
      for (const message of history) testOnlyMessageFlow(message.id, roomId, 'react-history-projection', message.delivery ?? 'accepted');
    }
    if (vault && channelHash && protocolMode === 'modern' && history) void writeMessages(vault, channelHash, history).catch((error) => debugError('Message history persistence failed', error));
  }, [joinedMessages, channelHash, protocolMode, vault]);

  const createModernChannel = useCallback(async (passphrase: string, displayName?: string): Promise<string> => {
    if (!chat) throw new Error('Chat not initialized');
    const invite = await chat.getLink();
    const secureVault = vault ?? await openModernVault(passphrase);
    if (displayName !== undefined) setProfileDisplayNameState(await writeProfileName(secureVault, displayName));
    const descriptor: ConversationDescriptor = { version: 1, relationship: 'invitation', roomId: invite.hash, controlCapability: invite.controlCapability, label: 'Private contact', updatedAt: Date.now() };
    await saveConversationDescriptor(secureVault, descriptor);
    const details = await connectModern(secureVault, descriptor, false, undefined, false, true);
    if (!details.signedInvitation) throw new Error('A signed first-contact invitation could not be created.');
    await saveConversationDescriptor(secureVault, { ...(await readConversationDescriptors(secureVault)).find(item => item.roomId === descriptor.roomId) ?? descriptor, pendingInvitationExpiresAt: details.signedInvitation.expiresAt }); await refreshConversations(secureVault);
    const fragment = encodeSignedModernInvitation(details.signedInvitation);
    return `${window.location.origin}${window.location.pathname}#${fragment}`;
  }, [chat, modern, vault]);

  const joinModernChannel = useCallback(async (parsed: ParsedModernInvite, passphrase: string, displayName?: string): Promise<void> => {
    const secureVault = vault ?? await openModernVault(passphrase);
    if (displayName !== undefined) setProfileDisplayNameState(await writeProfileName(secureVault, displayName));
    const { roomId, controlCapability: capability, address, identityCommitment } = parsed;
    const descriptor: ConversationDescriptor = { version: 1, relationship: 'accepted', roomId, controlCapability: capability, remoteAddress: address, remoteIdentityCommitment: identityCommitment, label: 'Private contact',
      ...(parsed.version === 2 ? { signedInvitation: parsed.invitation, bootstrapState: 'PENDING_LOCAL' as const } : { bootstrapState: 'FAILED_OR_UNSUPPORTED' as const }), updatedAt: Date.now() };
    const existing = (await readConversationDescriptors(secureVault)).find((item) => item.roomId === roomId);
    if (existing && existing.remoteIdentityCommitment && existing.remoteIdentityCommitment !== identityCommitment) throw new Error('The invitation identity differs from the saved contact.');
    const saved = existing && existing.bootstrapState === 'ESTABLISHED' ? existing : { ...existing, ...descriptor, updatedAt: Date.now() };
    await saveConversationDescriptor(secureVault, saved);
    if (!(existing && roomId === channelHash && modern)) await connectModern(secureVault, saved, parsed.version === 2, undefined, false);
    await refreshConversations(secureVault);
  }, [modern, vault, channelHash]);

  const updateProfileDisplayName = useCallback(async (name: string): Promise<void> => {
    if (!vault) throw new Error('Unlock this device before editing your profile.');
    const saved = await writeProfileName(vault, name);
    setProfileDisplayNameState(saved);
    // Publish to each existing protected relationship without selecting it in the UI.
    // The normal message consumer still persists every replayed message atomically.
    void (async () => {
      const contacts = await readConversationDescriptors(vault);
      for (const descriptor of contacts) {
        if (descriptor.roomId === channelHash && modern) { await shareProfile(modern, vault, ownFingerprint); continue; }
        if (!descriptor.remoteAddress || !descriptor.remoteIdentityCommitment) continue;
        const background = new ModernConversation(vault, loadVodozemacBindings);
        try {
          const details = await background.connect(descriptor.roomId, descriptor.controlCapability, descriptor.remoteAddress, descriptor.remoteIdentityCommitment, async (text, id) => {
            if (text.startsWith(PROFILE_PREFIX)) {
              const peer = await background.getContact();
              return { updates: await prepareProfileAcceptance(vault, descriptor.roomId, text, peer?.changeStatus === 'unchanged' ? peer.identityId : undefined), afterCommit: async () => { await refreshConversations(vault); } };
            }
            // Known gap (predates the chat-list snapshot): a message accepted on this short profile connection goes
            // to the encrypted history only, not to roomStates, so its chat-list row updates when the chat is opened.
            return { updates: [await prepareMessageAcceptance(vault, descriptor.roomId, { ...displayMessage('contact', text, 'received'), id })] };
          });
          await shareProfile(background, vault, details.ownFingerprint);
        } catch { /* Keep the local name; reconnect retries the durable profile outbox or republishes it. */ }
        finally { await background.close(false).catch(() => undefined); }
      }
    })().catch(() => undefined);
  }, [vault, modern, channelHash, ownFingerprint]);

  const setContactNickname = useCallback(async (roomId: string, nickname: string): Promise<void> => {
    if (!vault) throw new Error('Unlock this device before editing contacts.');
    const existing = conversations.find((item) => item.roomId === roomId);
    if (!existing) throw new Error('Saved contact is unavailable.');
    const trimmed = nickname.trim();
    if (trimmed.length > 80 || /[\u0000-\u001f\u007f]/.test(trimmed)) throw new Error('Contact name must be 1–80 characters.');
    const label = trimmed.replace(/\s+/g, ' ') || 'Private contact';
    await updateConversationDescriptor(vault, roomId, { label, localNickname: trimmed || undefined }); await refreshConversations(vault);
  }, [conversations, vault]);

  const setPendingInvitationDismissed = useCallback(async (roomId: string, dismissed: boolean): Promise<void> => {
    if (!vault) throw new Error('Unlock this device to update pending invitations.');
    const invitation = (await readConversationDescriptors(vault, false)).find(item => item.roomId === roomId);
    if (!invitation || invitation.relationship !== 'invitation' || invitation.remoteAddress) throw new Error('Only an unaccepted invitation can be dismissed locally.');
    await updateConversationDescriptor(vault, roomId, { locallyDismissed: dismissed });
    await refreshConversations(vault);
  }, [vault]);

  const setConversationArchived = useCallback(async (roomId: string, archived: boolean): Promise<void> => {
    const scope = plaintextSessionRef.current;
    if (!vault || vault.isLocked() || !scope?.isCurrent()) throw new Error('Unlock this device to organize saved conversations.');
    await updateConversationDescriptor(vault, roomId, { locallyArchived: archived });
    if (historyVault.current !== vault || plaintextSessionRef.current !== scope || !scope.isCurrent()) return;
    await refreshConversations(vault);
  }, [vault]);

  const restoreSession = useCallback(async (passphrase: string, onProgress?: (phase: UnlockPhase) => void): Promise<void> => {
    onProgress?.('unlocking');
    const secureVault = await openModernVault(passphrase);
    onProgress?.('opening');
    // Local eligibility first. Probe only rooms actually opened, avoiding hundreds of cold-start requests.
    const index = await refreshConversations(secureVault);
    setOrphanedConversationRecords(await diagnoseOrphanedConversationRecords(secureVault).catch(() => ({ roomIds: [], truncated: false, available: false })));
    // UX A11: the unlock screen waits only for local work. The first saved conversation connects in the
    // background, and a click on another conversation supersedes it.
    setAccountState('ready');
    void reconnectFirstConversation(secureVault, index.conversations);
  }, [modern]);

  const reconnectFirstConversation = async (secureVault: BrowserSecureStorage, descriptors: ConversationDescriptor[]): Promise<void> => {
    const operationId = ++conversationOpenGeneration.current;
    const current = () => conversationOpenGeneration.current === operationId && !secureVault.isLocked();
    let attempt = 0;
    for (const descriptor of descriptors) {
      if (descriptor.locallyArchived) continue;
      if (!current()) return;
      setPendingConversation({ roomId: descriptor.roomId, operationId, ...(attempt++ > 0 ? { fallback: true } : {}) });
      try {
        // Startup keeps the room-status probe so server-side expiry or deletion is reported at unlock;
        // it runs after the unlock screen has closed.
        const failure = await conversationEligibility(secureVault, descriptor, probeConversationRoom);
        if (failure) throw conversationFailure(failure);
        await connectModern(secureVault, descriptor, false, operationId);
        if (current()) setPendingConversation(undefined);
        return;
      }
      catch (error) {
        if (!current()) return;
        const code = classifySafeDiagnostic('conversation-open', error);
        setUnavailableConversations(items => [...items.filter(item => item.roomId !== descriptor.roomId), conversationDiagnostic(descriptor, code)]);
        setRoomState(descriptor.roomId, { connection: authoritativeTerminal(code) ? 'failed' : 'disconnected' });
        if (authoritativeTerminal(code)) setConversations(items => items.filter(item => item.roomId !== descriptor.roomId));
        if (code === 'NETWORK_FAILURE' || code === 'SERVICE_NOT_READY') break;
      }
    }
    if (current()) setPendingConversation(undefined);
  };

  const openConversation = useCallback(async (roomId: string): Promise<void> => {
    roomObservation.current?.abort();
    const operationId = ++conversationOpenGeneration.current;
    setPendingConversation({ roomId, operationId });
    setConversationOpenError(current => current?.roomId === roomId ? undefined : current);
    conversationOpenStage('started');
    if (roomId === channelHash && modern) {
      if (conversationOpenGeneration.current === operationId) setPendingConversation(undefined);
      conversationOpenStage('same-room'); return;
    }
    try {
      if (!vault) throw new Error('Unlock this device before opening a conversation.');
      const descriptor = conversations.find((item) => item.roomId === roomId);
      if (!descriptor) throw new Error('Conversation is unavailable.');
      // Local-only eligibility: opening a saved conversation must not wait on (or fail because of) a
      // cold or unreachable server. Terminal status is observed only if admission fails.
      const failure = await conversationEligibility(vault, descriptor);
      if (failure) throw conversationFailure(failure);
      conversationOpenStage('eligible');
      const observation = new AbortController(); roomObservation.current = observation;
      const currentObservation = () => historyVault.current === vault && roomObservationCurrent(
        { operation: operationId, scope: plaintextSession, descriptor },
        { operation: conversationOpenGeneration.current, scope: plaintextSessionRef.current,
          descriptor: conversationsRef.current.find(item => item.roomId === roomId),
          aborted: observation.signal.aborted, connected: roomStatesRef.current[roomId]?.connection === 'connected' },
      );
      const applyTerminal = (code: SafeDiagnosticCode) => {
        if (!currentObservation()) return;
        setUnavailableConversations(current => [...current.filter(item => item.roomId !== roomId), conversationDiagnostic(descriptor, code)]);
        setRoomState(roomId, { connection: 'failed' });
        setConversations(current => current.filter(item => item.roomId !== roomId));
        setConversationOpenError({ roomId, operationId, code });
      };
      try {
        await connectModern(vault, descriptor, false, operationId);
        // Authenticated admission is authoritative; no status query is needed on success.
        observation.abort();
      } catch (error) {
        // Failure diagnostics run off the opening path. They cannot revoke a newer admission.
        void observeAuthoritativeRoomState(descriptor, item => probeConversationRoom(item, observation.signal), applyTerminal, currentObservation);
        throw error;
      }
      conversationOpenStage('connected');
      if (conversationOpenGeneration.current === operationId) {
        setUnavailableConversations(current => current.filter(item => item.roomId !== roomId));
        setPendingConversation(undefined);
        setConversationOpenError(current => current?.roomId === roomId ? undefined : current);
      }
    } catch (error) {
      const code = classifySafeDiagnostic('conversation-open', error);
      if (conversationOpenGeneration.current === operationId) {
        conversationOpenStage('failed');
        setPendingConversation(undefined);
        setConversationOpenError({ roomId, operationId, code });
        const descriptor = conversations.find(item => item.roomId === roomId);
        setUnavailableConversations(current => [...current.filter(item => item.roomId !== roomId), conversationDiagnostic(descriptor ?? { roomId, label: 'Saved conversation' }, code)]);
        setRoomState(roomId, { connection: authoritativeTerminal(code) ? 'failed' : 'disconnected' });
        if (authoritativeTerminal(code)) setConversations(current => current.filter(item => item.roomId !== roomId));
      }
      throw error;
    }
  }, [channelHash, conversations, modern, vault, plaintextSession]);

  const verifyContact = useCallback(async (): Promise<void> => {
    if (!modern) throw new Error('No modern contact is open.');
    if (!contactIdentity) throw new Error('Contact identity is unavailable.');
    await modern.verifyContact(true, contactIdentity.identityId);
    setContactIdentity(await modern.getContact());
    if (modern.hasEstablishedSession()) await installModernCallSupport(modern);
    if (vault) void refreshConversations(vault).catch(() => undefined);
  }, [modern, contactIdentity, vault]);

  const unverifyContact = useCallback(async (): Promise<void> => {
    if (!modern) throw new Error('No modern contact is open.');
    await modern.unverifyContact();
    setContactIdentity(await modern.getContact());
    if (callActiveRef.current) await verificationTerminationRef.current();
    else {
      await releaseModernCallReceiver(modern);
    }
    if (vault) void refreshConversations(vault).catch(() => undefined);
  }, [modern, vault]);

  const acceptChangedIdentity = useCallback(async (): Promise<void> => {
    if (!modern) throw new Error('No modern contact is open.');
    if (callActiveRef.current) await verificationTerminationRef.current();
    await modern.acceptChangedIdentity();
    setContactIdentity(await modern.getContact());
    await releaseModernCallReceiver(modern);
    if (vault) void refreshConversations(vault).catch(() => undefined);
  }, [modern, vault]);

  const prepareVerifiedSessionRenewal = useCallback(async (): Promise<void> => {
    if (!modern) throw new Error('No private conversation is open.');
    await modern.prepareVerifiedSessionRenewal(true);
  }, [modern]);

  const requestDeviceEnrollment = useCallback(async (deviceId: string, publicIdentityReference: string, algorithm: string): Promise<void> => {
    if (!modern) throw new Error('No modern conversation is open.');
    await modern.requestDeviceEnrollment({ requestedDeviceId: deviceId, requestedPublicIdentityReference: publicIdentityReference, algorithm });
    setDeviceLifecycleState(await modern.getDeviceLifecycleState());
  }, [modern]);

  const approveDeviceEnrollment = useCallback(async (): Promise<void> => {
    if (!modern || !pendingDeviceEnrollment) throw new Error('No device enrollment request is pending.');
    await modern.approveDeviceEnrollment(pendingDeviceEnrollment, { deviceId: pendingDeviceEnrollment.requestedDeviceId, publicIdentityReference: pendingDeviceEnrollment.requestedPublicIdentityReference });
    setPendingDeviceEnrollment(undefined);
    setDeviceLifecycleState(await modern.getDeviceLifecycleState());
  }, [modern, pendingDeviceEnrollment]);

  const rejectDeviceEnrollment = useCallback(async (): Promise<void> => {
    if (!modern || !pendingDeviceEnrollment) throw new Error('No device enrollment request is pending.');
    await modern.rejectDeviceEnrollment(pendingDeviceEnrollment);
    setPendingDeviceEnrollment(undefined);
  }, [modern, pendingDeviceEnrollment]);

  const confirmDeviceEnrollment = useCallback(async (): Promise<void> => {
    if (!modern || !pendingDeviceApproval) throw new Error('No device enrollment approval is pending.');
    await modern.confirmDeviceEnrollment(pendingDeviceApproval);
    setPendingDeviceApproval(undefined);
    setDeviceLifecycleState(await modern.getDeviceLifecycleState());
  }, [modern, pendingDeviceApproval]);

  const revokeDevice = useCallback(async (deviceId: string): Promise<void> => {
    if (!modern) throw new Error('No modern conversation is open.');
    await modern.revokeDevice(deviceId);
    setDeviceLifecycleState(await modern.getDeviceLifecycleState());
  }, [modern]);

  // Join existing channel using the invitation's roomId + secret
  const joinChannel = useCallback(
    async (roomId: string, secret: string, controlCapability: string) => {
      if (!chat) throw new Error('Chat not initialized');
      try {
        if (modern) await modern.close(false);
        selectedConversation.current = undefined; selectedConnection.current = undefined;
        setModern(null);
        setModernCallComposition(null);
        // Check for channel status before joining
        const baseUrl = getRuntimeConfig().baseUrl;
        const statusRes = await fetch(`${baseUrl}/api/chat-link/status/${encodeURIComponent(roomId)}`, {
          headers: { 'X-K3ncrypt-Control-Capability': controlCapability },
        });
        if (statusRes.status === 410) {
          throw new Error('CHANNEL_DELETED');
        }
        if (!statusRes.ok) {
          throw new Error('Failed to verify channel status');
        }

        // Auto-generate User ID
        const newUserId = (utils as any).generateUUID();
        setUserId(newUserId);

        await chat.setChannel(roomId, secret, newUserId, controlCapability);
        setProtocolMode('legacy');
        setChannelHash(roomId);
        setIsConnected(true);

        // Setup listeners
        setupChatListeners(chat, roomId);

        // Check for existing users
        await checkExistingUsers(chat);
      } catch (err) {
        debugError('Conversation join failed', err);
        throw err;
      }
    },
    [chat, modern]
  );

  // Web gap 5 (Android K3-202): Send while the chat is still joining. Memory only; see product/queuedSends.
  const queuedSends = useRef(new QueuedSends());
  const refusedQueuedSends = useRef(new Map<string, { roomId: string; text: string }>());
  const [queuedSendVersion, setQueuedSendVersion] = useState(0);
  const queueableDescriptor = (roomId: string, text: string): ConversationDescriptor | undefined => {
    if (!roomId || roomId !== displayedRoomId || !vault || vault.isLocked() || accountState !== 'ready' || text.startsWith('k3ncrypt-')) return undefined;
    if (!openableWhileJoining(savedContactVerification[roomId])) return undefined;
    const descriptor = conversationsRef.current.find((item) => item.roomId === roomId);
    return descriptor && descriptor.relationship === 'accepted' && descriptor.bootstrapState === 'ESTABLISHED' && descriptor.remoteAddress && descriptor.remoteIdentityCommitment
      ? descriptor : undefined;
  };

  /** The normal encrypted send for a joined room, replacing a queued "Sending…" placeholder in place. */
  const sendQueuedText = async (conversation: ModernConversation, secureVault: BrowserSecureStorage, ownAddress: string, roomId: string, text: string, placeholderId: string): Promise<void> => {
    const outgoing = { ...displayMessage(ownAddress, text, 'sent'), delivery: 'pending' as const };
    const place = (message: Message) => setRoomMessages(roomId, (current) => current.some((item) => item.id === placeholderId)
      ? current.map((item) => item.id === placeholderId ? message : item) : [...current, message]);
    try {
      const clientId = await conversation.sendWithReceipt(text, async (id) => prepareMessageAcceptance(secureVault, roomId, { ...outgoing, id }));
      const accepted = acceptedDeliveries.current.delete(clientId);
      const rejected = rejectedDeliveries.current.delete(clientId);
      place({ ...outgoing, id: clientId, relayAccepted: storedDeliveries.current.delete(clientId) || accepted, delivery: accepted ? 'accepted' : rejected ? 'failed' : 'pending' });
    } catch (error) {
      place({ ...outgoing, delivery: 'failed' });
      debugError('Message send failed', error);
      throw error;
    }
  };

  /** Nothing was sent. The text stays visible as "Not sent"; Retry (joined room only) goes through the normal send. */
  const refuseQueued = (entry: { id: string; roomId: string; text: string }): void => {
    refusedQueuedSends.current.set(entry.id, { roomId: entry.roomId, text: entry.text });
    setRoomMessages(entry.roomId, (current) => current.map((item) => item.id === entry.id ? { ...item, delivery: 'held' } : item));
  };

  // An open that ends without joining that chat (failed, superseded, or the restore moved on) does not leave texts
  // "Sending…" to go out much later: they become "Not sent".
  const lastPendingRoom = useRef<string>();
  useEffect(() => {
    const previous = lastPendingRoom.current;
    lastPendingRoom.current = pendingConversation?.roomId;
    if (!previous || previous === pendingConversation?.roomId || previous === channelHash) return;
    queuedSends.current.takeAll(previous).forEach(refuseQueued);
  }, [pendingConversation, channelHash]);

  // Joined: send what waited for this room, once each, in order, after the same identity checks.
  useEffect(() => {
    const roomId = channelHash;
    if (!roomId || protocolMode !== 'modern' || !modern || !vault || !userId || queuedSends.current.size(roomId) === 0) return;
    const conversation = modern; const secureVault = vault; const ownAddress = userId;
    const ready = () => openRoomRef.current === roomId && selectedConversation.current === conversation && historyVault.current === secureVault && !secureVault.isLocked();
    void flushQueuedSends(queuedSends.current, roomId, {
      ready,
      allowed: async (entry) => conversation.hasEstablishedSession() && conversation.getSessionHealth() !== 'unhealthy' &&
        queuedSendAllowed(entry.pin, await conversation.getContact(), conversationsRef.current.find((item) => item.roomId === roomId)),
      send: (entry) => sendQueuedText(conversation, secureVault, ownAddress, roomId, entry.text, entry.id),
      refused: refuseQueued,
    });
  }, [channelHash, modern, protocolMode, queuedSendVersion, userId, vault]);

  // Lock or leaving the account: forget everything that waited (it was never stored).
  useEffect(() => {
    if (plaintextSession) return;
    const dropped = new Set(queuedSends.current.dropAll());
    refusedQueuedSends.current.forEach((_, id) => dropped.add(id));
    refusedQueuedSends.current.clear();
    if (dropped.size) setRoomStates((current) => Object.fromEntries(Object.entries(current).map(([roomId, room]) =>
      [roomId, room.messages.some((item) => dropped.has(item.id)) ? { ...room, messages: room.messages.filter((item) => !dropped.has(item.id)) } : room])));
  }, [plaintextSession]);

  // A removed chat loses its waiting texts.
  useEffect(() => {
    const dropped = queuedSends.current.retainRooms(new Set(conversations.map((item) => item.roomId)));
    dropped.forEach((ids, roomId) => setRoomMessages(roomId, (current) => current.filter((item) => !ids.includes(item.id))));
    refusedQueuedSends.current.forEach((item, id) => { if (!conversations.some((saved) => saved.roomId === item.roomId)) refusedQueuedSends.current.delete(id); });
  }, [conversations, setRoomMessages]);

  // A chat shown while it opens gets its saved history at once (read from this device only).
  useEffect(() => {
    const roomId = openingRoomId; const secureVault = vault;
    if (!roomId || !secureVault || secureVault.isLocked()) return undefined;
    let live = true;
    void readMessages(secureVault, roomId).then((history) => {
      if (!live || historyVault.current !== secureVault) return;
      setRoomMessages(roomId, (current) => {
        const known = new Set(current.map((item) => item.id));
        const missing = history.filter((item) => !known.has(item.id));
        return missing.length ? [...missing, ...current].sort((left, right) => left.timestamp.getTime() - right.timestamp.getTime()) : current;
      });
    }).catch(() => undefined);
    return () => { live = false; };
  }, [openingRoomId, vault, setRoomMessages]);

  // Send message
  const sendMessage = useCallback(
    async (text: string, roomId?: string) => {
      const target = roomId ?? channelHash;
      const joined = protocolMode === 'modern' && Boolean(modern && vault && userId) && target === channelHash;
      if (target && (!joined || queuedSends.current.busy(target))) {
        const descriptor = queueableDescriptor(target, text);
        if (descriptor) {
          const entry = queuedSends.current.enqueue(target, text, { contactId: descriptor.remoteAddress!, identityId: descriptor.remoteIdentityCommitment! });
          addMessage(target, { ...displayMessage(userId || 'me', text, 'sent'), id: entry.id, delivery: 'pending' });
          setQueuedSendVersion((value) => value + 1);
          return;
        }
        if (target !== channelHash) throw new Error(target === openingRoomId ? NOT_SENT_STILL_OPENING : 'Chat not ready');
      }
      if (!userId || (protocolMode === 'legacy' && !chat) || (protocolMode === 'modern' && (!modern || !vault || !channelHash))) throw new Error('Chat not ready');
      const ownerRoomId = channelHash || 'legacy';
      const outgoing = { ...displayMessage(userId, text, 'sent'), delivery: 'pending' as const };
      try {
        if (protocolMode === 'modern') {
          const roomId = ownerRoomId;
          const activeConversation = modern!;
          let activeConversationRoomId: string | undefined;
          if (process.env.NODE_ENV !== 'production' && (globalThis as typeof globalThis & { __K3NCRYPT_TEST_ONLY_DIAGNOSTICS__?: boolean }).__K3NCRYPT_TEST_ONLY_DIAGNOSTICS__ === true) {
            activeConversationRoomId = (await activeConversation.testOnlyCryptoSnapshot()).conversationId;
          }
          const diag = globalThis as typeof globalThis & { __K3NCRYPT_NEXT_MESSAGE_EVENT_ID__?: string };
          testOnlyMessageFlow(diag.__K3NCRYPT_NEXT_MESSAGE_EVENT_ID__, roomId, 'visible-send-action', 'selected-room');
          testOnlyMessageFlow(diag.__K3NCRYPT_NEXT_MESSAGE_EVENT_ID__, roomId, 'active-room-selection', selectedConversation.current === activeConversation && channelHash === roomId ? 'same-room' : 'mismatch');
          if (process.env.NODE_ENV !== 'production' && (globalThis as typeof globalThis & { __K3NCRYPT_TEST_ONLY_DIAGNOSTICS__?: boolean }).__K3NCRYPT_TEST_ONLY_DIAGNOSTICS__ === true) {
            const binding = await activeConversation.testOnlyCryptoSnapshot();
            testOnlyMessageFlow(diag.__K3NCRYPT_NEXT_MESSAGE_EVENT_ID__, roomId, 'context-selected-room-at-send', channelHash === roomId ? 'bound' : 'mismatch');
            testOnlyMessageFlow(diag.__K3NCRYPT_NEXT_MESSAGE_EVENT_ID__, binding.conversationId ?? '', 'modern-object-room-at-send', binding.conversationId === roomId ? 'matches-context' : 'mismatch');
          }
          const clientId = await modern!.sendWithReceipt(text, async (id) =>
            prepareMessageAcceptance(vault!, roomId, { ...outgoing, id }));
          const accepted = acceptedDeliveries.current.delete(clientId);
          const rejected = rejectedDeliveries.current.delete(clientId);
          testOnlyMessageFlow(clientId, roomId, 'context-send-room', selectedConversation.current === activeConversation && channelHash === roomId ? 'same-active-room' : 'selection-changed-during-send');
          if (activeConversationRoomId) testOnlyMessageFlow(clientId, activeConversationRoomId, 'context-send-modern-object-room', activeConversationRoomId === roomId ? 'matches-selected-room' : 'mismatch');
          addMessage(roomId, { ...outgoing, id: clientId, relayAccepted: storedDeliveries.current.delete(clientId) || accepted, delivery: accepted ? 'accepted' : rejected ? 'failed' : 'pending' });
          testOnlyMessageFlow(clientId, roomId, 'sender-history-projected', accepted ? 'accepted' : rejected ? 'failed' : 'pending');
          const contact = await activeConversation.getContact();
          if (!callActiveRef.current && activeConversation.hasEstablishedSession() && contact?.verification === 'verified' && contact.changeStatus === 'unchanged' && selectedConversation.current === activeConversation) {
            await installModernCallSupport(activeConversation, true).catch(() => setCallError('Call signaling is unavailable for this saved contact.'));
          }
          return;
        }
        await chat!.encrypt({ text, image: '' }).send();
        addMessage(ownerRoomId, { ...outgoing, delivery: 'accepted' });
      } catch (err) {
        addMessage(ownerRoomId, { ...outgoing, delivery: 'failed' });
        debugError('Message send failed', err);
        throw err;
      }
    },
    [addMessage, channelHash, chat, modern, protocolMode, userId, vault, displayedRoomId, accountState]
  );

  const retryMessage = useCallback(async (messageId: string): Promise<void> => {
    // Retry acts on the joined room only; a chat still opening offers no Retry.
    if (openingRoomId) throw new Error('Message retry is unavailable.');
    const refusedQueued = refusedQueuedSends.current.get(messageId);
    if (refusedQueued && refusedQueued.roomId === channelHash) {
      refusedQueuedSends.current.delete(messageId);
      setRoomMessages(refusedQueued.roomId, (current) => current.filter((message) => message.id !== messageId));
      return sendMessage(refusedQueued.text, refusedQueued.roomId);
    }
    const failed = (joinedMessages ?? []).find((message) => message.id === messageId && message.type === 'sent' && ['failed', 'held'].includes(message.delivery ?? ''));
    if (!failed) throw new Error('Message retry is unavailable.');
    const roomId = channelHash;
    if (failed.delivery === 'held') {
      if (failed.text.startsWith('k3ncrypt-file-')) throw new Error('Select the original file and send a new protected transfer.');
      if (protocolMode !== 'modern' || !modern || !vault || !userId) throw new Error('A secure retry is unavailable.');
      const outgoing = { ...displayMessage(userId, failed.text, 'sent'), delivery: 'pending' as const };
      const clientId = await modern.sendWithReceipt(failed.text, async (id) =>
        prepareHeldTextRetry(vault, roomId, failed.id, { ...outgoing, id }), failed.id);
      const accepted = acceptedDeliveries.current.delete(clientId);
      const rejected = rejectedDeliveries.current.delete(clientId);
      const relayAccepted = storedDeliveries.current.delete(clientId) || accepted;
      setRoomMessages(roomId, (current) => [...current.filter((message) => message.id !== failed.id), {
        ...outgoing, id: clientId, relayAccepted, delivery: accepted ? 'accepted' : rejected ? 'failed' : 'pending',
      }]);
      return;
    }
    if (protocolMode === 'modern' && modern && vault && userId && await modern.isTerminallyRejected(messageId)) {
      const outgoing = { ...displayMessage(userId, failed.text, 'sent'), delivery: 'pending' as const };
      const clientId = await modern.sendWithReceipt(failed.text, async (id) =>
        prepareMessageAcceptance(vault, roomId, { ...outgoing, id }));
      const accepted = acceptedDeliveries.current.delete(clientId);
      const rejected = rejectedDeliveries.current.delete(clientId);
      addMessage(roomId, { ...outgoing, id: clientId, relayAccepted: storedDeliveries.current.delete(clientId) || accepted, delivery: accepted ? 'accepted' : rejected ? 'failed' : 'pending' });
      return;
    }
    setRoomMessages(roomId, (current) => current.map((message) => message.id === messageId ? { ...message, delivery: 'pending' } : message));
    try {
      if (protocolMode === 'modern') await modern?.retryPending();
      else {
        if (!chat) throw new Error('Chat is unavailable.');
        await chat.encrypt({ text: failed.text, image: '' }).send();
        setRoomMessages(roomId, (current) => current.map((message) => message.id === messageId ? { ...message, delivery: 'accepted' } : message));
      }
    } catch (error) {
      setRoomMessages(roomId, (current) => current.map((message) => message.id === messageId ? { ...message, delivery: 'failed' } : message));
      throw error;
    }
  }, [addMessage, channelHash, chat, joinedMessages, modern, openingRoomId, protocolMode, sendMessage, setRoomMessages, userId, vault]);

  useEffect(() => {
    const retry = () => { if (modern) void modern.retryPending(); };
    window.addEventListener('online', retry);
    return () => window.removeEventListener('online', retry);
  }, [modern]);

  const updatePrivacyPreferences = useCallback((next: Partial<PrivacyPreferences>): void => {
    // The ref is updated at once so a call started right after (connection helper retry) sees the change.
    // Merged onto what is saved now, so values another tab saved meanwhile are kept.
    const written = updateStoredPrivacyPreferences(next);
    privacyPreferencesRef.current = written;
    setPrivacyPreferences(written);
  }, []);

  // Lock now and idle lock: the vault's own lock, the locked account state, then the boot path again (product/sessionLock).
  const lockChannel = useRef<{ announce(): void; close(): void }>();
  const lockSession = useCallback(async (options: { endCall?: () => Promise<unknown>; announce?: boolean } = {}): Promise<void> => {
    // The last chat-list rows reach the vault before it locks and the page reloads.
    await flushChatListRef.current().catch(() => undefined);
    return lockVaultSession({
    vault: historyVault.current, endCall: options.endCall, announce: options.announce ? () => lockChannel.current?.announce() : undefined,
    closeAlerts: () => closeNotifications(), showLocked: () => setAccountState('locked'), reload: () => window.location.reload(),
    });
  }, []);
  // A call is never cut silently: Lock now asks first and ends it on purpose.
  const lockNow = useCallback(async (): Promise<void> => {
    if (!callActiveRef.current) return lockSession({ announce: true });
    if (!window.confirm('Locking ends your call and locks every open tab. Lock now?')) return;
    return lockSession({ endCall: () => endCallRef.current(), announce: true });
  }, [lockSession]);
  // Lock now in any tab locks this one too; a call here ends, because the lock was explicit.
  // Open from boot, so a tab that is still unlocking hears it too (product/sessionLock createLockGate).
  useEffect(() => {
    const channel = openLockChannel(() => {
      if (lockGate.current.remoteLock() !== 'lock-now') return;
      void lockSession({ endCall: callActiveRef.current ? () => endCallRef.current() : undefined });
    });
    lockChannel.current = channel;
    return () => { channel.close(); if (lockChannel.current === channel) lockChannel.current = undefined; };
  }, [lockSession]);
  // Another tab changed a setting: take it, so this tab never writes its old value back.
  useEffect(() => {
    const onStorage = (event: StorageEvent): void => {
      if (event.key !== null && event.key !== PRIVACY_PREFERENCES_KEY) return;
      const current = readPrivacyPreferences();
      privacyPreferencesRef.current = current;
      setPrivacyPreferences(current);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  // Idle lock never runs during a call (the person is on it); the count restarts when the call ends.
  useEffect(() => {
    if (accountState !== 'ready' || typeof window === 'undefined') return undefined;
    const watcher = createIdleLockWatcher({ target: [window, document], minutes: privacyPreferences.idleLockMinutes, callInProgress: () => callKeepsAppInUse(callActiveRef.current, callLifecycleRef.current), onLock: () => { void lockSession(); } });
    return () => watcher.stop();
  }, [accountState, privacyPreferences.idleLockMinutes, lockSession]);

  const attachmentRequestHeaders = useCallback(async (operation: 'attachment:create' | 'attachment:read' | 'attachment:write' | 'attachment:delete' = 'attachment:read'): Promise<Record<string, string>> => {
    if (!modern || protocolMode !== 'modern') throw new Error('Protected media requires a modern private session.');
    return modern.attachmentAuthorizationHeaders(operation);
  }, [modern, protocolMode]);

  const roomConversation = (roomId: string): ModernConversation => {
    const state = roomStatesRef.current[roomId];
    if (!state || state.connection !== 'connected' || !state.conversation) throw new Error('This room is not connected for protected operations.');
    return state.conversation;
  };

  const attachmentRequestHeadersForRoom = useCallback(async (roomId: string, operation: 'attachment:create' | 'attachment:read' | 'attachment:write' | 'attachment:delete' = 'attachment:read'): Promise<Record<string, string>> => {
    return roomConversation(roomId).attachmentAuthorizationHeaders(operation);
  }, []);

  const fileTransferBindingForRoom = useCallback(async (roomId: string, verified: boolean, refresh = true) => {
    return roomConversation(roomId).fileTransferBinding(verified, refresh);
  }, []);

  const fileTransferBinding = useCallback(async (verified: boolean) => {
    if (!channelHash || protocolMode !== 'modern') throw new Error('Verified modern contact required.');
    return fileTransferBindingForRoom(channelHash, verified);
  }, [channelHash, fileTransferBindingForRoom, protocolMode]);

  const sendMessageForRoom = useCallback(async (roomId: string, text: string): Promise<void> => {
    if (!vault || !userId) throw new Error('Chat not ready.');
    const conversation = roomConversation(roomId);
    const outgoing = { ...displayMessage(userId, text, 'sent'), delivery: 'pending' as const };
    try {
      const clientId = await conversation.sendWithReceipt(text, async id => prepareMessageAcceptance(vault, roomId, { ...outgoing, id }));
      const accepted = acceptedDeliveries.current.delete(clientId);
      addMessage(roomId, { ...outgoing, id: clientId, relayAccepted: storedDeliveries.current.delete(clientId) || accepted, delivery: accepted ? 'accepted' : 'pending' });
      if (text.startsWith('k3ncrypt-file-')) setRoomState(roomId, { fileReferences: [...new Set([...(roomStatesRef.current[roomId]?.fileReferences ?? []), text])] });
      const contact = await conversation.getContact();
      if (!callActiveRef.current && conversation.hasEstablishedSession() && contact?.verification === 'verified' && contact.changeStatus === 'unchanged' && selectedConversation.current === conversation) {
        await installModernCallSupport(conversation, true).catch(() => setCallError('Call signaling is unavailable for this saved contact.'));
      }
    } catch (error) {
      addMessage(roomId, { ...outgoing, delivery: 'failed' });
      throw error;
    }
  }, [addMessage, vault, userId]);

  const clearCallMedia = useCallback((): void => {
    if (callMediaPoll.current) clearInterval(callMediaPoll.current);
    callMediaPoll.current = undefined;
    activeLegacyCall.current = undefined;
    setLocalCallStream(undefined);
    setRemoteCallStream(undefined);
    setMicrophoneMutedState(false);
    setCameraEnabledState(false);
    setCallMediaMode('audio');
    callMediaFailureRef.current = undefined;
  }, []);

  const reflectCallMedia = useCallback((call: IE2ECall): void => {
    setLocalCallStream(call.localStream);
    setRemoteCallStream(call.remoteStream);
    setCameraEnabledState(Boolean(call.localStream?.getVideoTracks().some((track) => track.enabled && track.readyState === 'live')));
  }, []);

  const setupLegacyCallMedia = useCallback((call: IE2ECall): void => {
    if (callMediaPoll.current) clearInterval(callMediaPoll.current);
    activeLegacyCall.current = call;
    setCallMediaMode(call.mediaKind);
    reflectCallMedia(call);
    // WebRTC publishes streams asynchronously. This observes SDK-owned media
    // state for rendering; it does not create a second media lifecycle.
    callMediaPoll.current = setInterval(() => reflectCallMedia(call), 250);
  }, [reflectCallMedia]);

  useEffect(() => () => { if (callMediaPoll.current) clearInterval(callMediaPoll.current); }, []);
  useEffect(() => () => {
    callMediaUnsubscribe.current?.();
    callMediaUnsubscribe.current = null;
    const installing = new Set([...callReceivers.current.keys(), ...callReceiverInstallations.current.keys()]);
    for (const conversation of installing) {
      callReceiverEpochs.current.set(conversation, (callReceiverEpochs.current.get(conversation) ?? 0) + 1);
    }
    for (const receiver of callReceivers.current.values()) {
      receiver.stateUnsubscribe();
      receiver.protocolUnsubscribe();
    }
    callReceivers.current.clear();
    callNegotiator.current?.dispose();
    callNegotiator.current = undefined;
    callSupportConversation.current = null;
  }, []);

  // Calls to a phone that may be closed: ask the relay for a content-free wake-up, and if the contact is not in the room yet,
  // wait (up to 60 s) for their phone to wake and unlock before placing the invite. Never delays a call to someone who is present.
  const callWake = useRef(new CallWakeCoordinator());
  const placeInvite = useCallback(async (conversation: ModernConversation, mediaMode?: 'video'): Promise<void> => {
    // "Always relay calls" with no relay: stop before the contact's phone rings. The connection itself checks again.
    if (privacyPreferencesRef.current.alwaysRelayCalls) await callConnectionConfig(conversation, getRuntimeConfig().webrtc, privacyPreferencesRef.current, setTurnConfigured);
    const decision = await callWake.current.prepare(conversation, () => {
      setCallActive(true); setIsIncomingCall(false); setCallWasOutgoing(true); setCallLifecycleState('ringing');
      setCallStatus('Calling… their phone may need to wake');
    });
    if (decision === 'cancelled') return;
    if (decision === 'no-answer') { setCallActive(false); setCallLifecycleState('timeout'); setCallStatus('No answer'); return; }
    // A message sent or received during the wait replaces the call receiver. Invite on the current one, or the contact's
    // answer reaches a receiver that does not know this call.
    placingCall.current = conversation;
    let composition: AuthenticatedCallComposition; let call: Awaited<ReturnType<AuthenticatedCallComposition['invite']>>;
    try {
      await callReceiverInstallations.current.get(conversation)?.catch(() => undefined);
      await installModernCallSupport(conversation);
      const receiver = callReceivers.current.get(conversation);
      if (!receiver) throw new Error('Call support is not ready.');
      if (!callWake.current.invited) return;
      composition = receiver.composition;
      call = await composition.invite(mediaMode ?? 'audio', { keepRingingIfUndelivered: true });
    } finally { if (placingCall.current === conversation) placingCall.current = null; }
    // The relay keeps no call signals: if the contact was not really reachable when the invite went out (asleep, locked,
    // or the wake answer was slow), send the same invitation again each time they join while the call is unanswered.
    void callWake.current.reinviteOnJoin(conversation, () => composition.reinvite?.(call.callId) ?? Promise.resolve(false), Math.max(0, call.expiresAt - Date.now()));
  }, []);

  // Start call
  const startCall = useCallback(async () => {
    if (protocolMode === 'modern') {
      setCallError(undefined);
      const conversation = modern;
      if (!conversation || selectedConversation.current !== conversation) { callStartDiagnostic('conversation'); throw new Error('Modern conversation is not ready for calling.'); }
      if (callActiveRef.current) throw new Error('A call is already active.');
      try { await installModernCallSupport(conversation, true); }
      catch (error) { callStartDiagnostic('support', error); throw error; }
      if (selectedConversation.current !== conversation || callSupportConversation.current !== conversation || !callNegotiator.current) {
        callStartDiagnostic('support'); throw Object.assign(new Error('Calls need a checked contact. Check this contact, then try again.'), { safeDiagnosticCode: 'VERIFICATION_REQUIRED' });
      }
      try { await placeInvite(conversation); }
      catch (error) { callStartDiagnostic('invite', error); throw error; }
      return;
    }
    throw Object.assign(new Error('Calls need a checked contact. Older room invitations can’t be checked.'), { safeDiagnosticCode: 'VERIFICATION_REQUIRED' });
  }, [modern, protocolMode, placeInvite]);

  const startVideoCall = useCallback(async () => {
    if (protocolMode === 'modern') {
      setCallError(undefined);
      const conversation = modern;
      if (!conversation || selectedConversation.current !== conversation) { callStartDiagnostic('conversation'); throw new Error('Modern conversation is not ready for calling.'); }
      if (callActiveRef.current) throw new Error('A call is already active.');
      try { await installModernCallSupport(conversation, true); }
      catch (error) { callStartDiagnostic('support', error); throw error; }
      if (selectedConversation.current !== conversation || callSupportConversation.current !== conversation || !callNegotiator.current) {
        callStartDiagnostic('support'); throw Object.assign(new Error('Calls need a checked contact. Check this contact, then try again.'), { safeDiagnosticCode: 'VERIFICATION_REQUIRED' });
      }
      try { await placeInvite(conversation, 'video'); }
      catch (error) { callStartDiagnostic('invite', error); throw error; }
      return;
    }
    throw Object.assign(new Error('Calls need a checked contact. Older room invitations can’t be checked.'), { safeDiagnosticCode: 'VERIFICATION_REQUIRED' });
  }, [modern, protocolMode, placeInvite]);

  const acceptCall = useCallback(async () => {
    const modernIncoming = activeModernCall();
    if (modernIncoming?.conversation) {
      const { conversation, receiver, callId } = modernIncoming;
      if (!receiver || !callId) throw new Error('No authenticated incoming call is available.');
      await installModernCallSupport(conversation);
      const composition = receiver.composition;
      if (!composition || callSupportConversation.current !== conversation || !callNegotiator.current) throw new Error('Authenticated call media is not ready.');
      modernCallCompositionRef.current = composition;
      setModernCallComposition(composition);
      const incoming = await composition.service.get(callId);
      if (!incoming) throw new Error('Incoming call is unavailable.');
      try {
        await callNegotiator.current.acceptIncoming(incoming);
        locallyAcceptedCalls.current.add(callId);
        await composition.accept(callId);
      } catch (error) {
        locallyAcceptedCalls.current.delete(callId);
        recordCallFailure('callee-accept', error);
        const failure = callSetupFailure(error);
        setCallError(failure.message);
        localCallHistory.current.failed(callId);
        await callNegotiator.current.end(callId).catch(() => undefined);
        setCallLifecycleState(failure.kind);
        setCallStatus(failure.kind === 'verification-required' ? 'Check needed' : failure.kind === 'signaling-failed' ? 'Call negotiation failed' : 'Call media could not start');
      }
      return;
    }
    if (protocolMode === 'modern') throw new Error('No authenticated incoming call is available.');
    if (!chat) throw new Error('Chat not initialized');
    try {
      await chat.acceptCall();
      setCallActive(true);
      setIsIncomingCall(false);
      setCallLifecycleState('connecting');
      setCallStatus('Connecting...');
    } catch (err) {
      debugError('Call acceptance failed', err);
      throw err;
    }
  }, [activeModernCall, chat, protocolMode]);

  const rejectCall = useCallback(async () => {
    const modernIncoming = activeModernCall();
    if (modernIncoming?.conversation) {
      if (!modernIncoming.receiver || !modernIncoming.callId) throw new Error('No authenticated incoming call is available.');
      await modernIncoming.receiver.composition.reject(modernIncoming.callId);
      setCallActive(false);
      setIsIncomingCall(false);
      return;
    }
    if (protocolMode === 'modern') throw new Error('No authenticated incoming call is available.');
    if (!chat) throw new Error('Chat not initialized');
    try {
      await chat.rejectCall();
      setIsIncomingCall(false);
      setCallActive(false);
      setCallLifecycleState('rejected');
      setCallStatus('Call Rejected');
    } catch (err) {
      debugError('Call rejection failed', err);
      throw err;
    }
  }, [activeModernCall, chat, protocolMode]);

  const cancelCall = useCallback(async () => {
    // Still waiting for the contact's phone to wake: nothing was ever sent to them, so stop waiting and cancel the wake-up.
    // If the invite was already sent, the wake-up cancel also stops a phone that is still ringing from the push.
    if (callWake.current.cancel() === 'stopped') {
      setCallActive(false); setIsIncomingCall(false); setCallLifecycleState('cancelled'); setCallStatus('Call Cancelled');
      return;
    }
    const modernCall = activeModernCall();
    if (modernCall?.conversation) {
      if (!modernCall.receiver || !modernCall.callId) throw new Error('No authenticated outgoing call is available.');
      await modernCall.receiver.composition.cancel(modernCall.callId);
      setCallActive(false);
      setIsIncomingCall(false);
      return;
    }
    if (protocolMode === 'modern') throw new Error('No authenticated outgoing call is available.');
    if (!chat) throw new Error('Chat not initialized');
    try {
      await chat.cancelCall();
      setCallActive(false);
      setIsIncomingCall(false);
      setCallStatus('Call Cancelled');
    } catch (err) {
      debugError('Call cancellation failed', err);
      throw err;
    }
  }, [activeModernCall, chat, protocolMode]);

  // End call
  const endCall = useCallback(async () => {
    const activeModern = activeModernCall();
    const activeCallId = activeModern?.callId ?? modernCallId;
    const negotiator = callNegotiator.current;
    const composition = activeModern?.receiver?.composition ?? modernCallComposition;
    const termination = activeModern?.conversation && composition && activeCallId
      ? (negotiator ? negotiator.end(activeCallId) : composition.end(activeCallId))
      : chat && protocolMode === 'legacy'
        ? chat.endCall()
        : Promise.resolve();
    // Hide the call UI immediately; the negotiator keeps media alive only until
    // the authenticated terminal signal is attempted, then releases it.
    setCallActive(false);
    setIsIncomingCall(false);
    setCallDuration(0);
    setModernCallId(undefined);
    setCallLifecycleState('ended');
    setCallStatus('Call Ended');
    clearCallMedia();
    try {
      await termination;
    } catch (err) {
      debugError('Call end failed', err);
    }
  }, [activeModernCall, chat, clearCallMedia, modernCallComposition, modernCallId, protocolMode]);
  endCallRef.current = endCall;
  verificationTerminationRef.current = async (): Promise<void> => {
    if (verificationTerminationPending.current) return verificationTerminationPending.current;
    const callId = modernCallIdRef.current;
    const composition = modernCallCompositionRef.current;
    const termination = (async (): Promise<void> => {
      setCallError(CHECK_BEFORE_CALLING);
      setCallActive(false);
      callActiveRef.current = false;
      setIsIncomingCall(false);
      setCallDuration(0);
      if (callId && composition) {
        await composition.terminateLocally(callId).catch(() => undefined);
        await callNegotiator.current?.terminateLocally(callId).catch(() => undefined);
      }
      callMediaUnsubscribe.current?.();
      callMediaUnsubscribe.current = null;
      await callNegotiator.current?.dispose();
      callNegotiator.current = undefined;
      callSupportConversation.current = null;
      modernCallCompositionRef.current = null;
      setModernCallComposition(null);
      activeCallRoomIdRef.current = undefined;
      setActiveCallRoomId(undefined);
      setModernCallId(undefined);
      modernCallIdRef.current = undefined;
      setCallLifecycleState('verification-required');
      setCallStatus('Check needed');
      clearCallMedia();
    })();
    verificationTerminationPending.current = termination;
    try { await termination; }
    finally { if (verificationTerminationPending.current === termination) verificationTerminationPending.current = undefined; }
  };

  useEffect(() => {
    if (!callActive || protocolMode !== 'modern' || !modernCallId || !modernCallComposition) return;
    return modernCallComposition.watchVerification(() => verificationTerminationRef.current());
  }, [callActive, modernCallComposition, modernCallId, protocolMode]);

  useEffect(() => {
    if (!modern) return;
    return modern.onPeerDisconnect(() => {
      if (callActiveRef.current) void endCallRef.current();
    });
  }, [modern]);

  useEffect(() => {
    if (!callActive || protocolMode !== 'modern' || !modernCallId) return;
    return bindPageHideCallTermination(window, () => {
      const termination = isIncomingCall
        ? rejectCall()
        : callLifecycleState === 'ringing'
          ? cancelCall()
          : endCall();
      return termination;
    });
  }, [callActive, callLifecycleState, cancelCall, endCall, isIncomingCall, modernCallId, protocolMode, rejectCall]);

  const setMicrophoneMuted = useCallback((muted: boolean): void => {
    if (protocolMode === 'modern') {
      callNegotiator.current?.setMicrophoneEnabled(!muted);
      setMicrophoneMutedState(muted);
      return;
    }
    const call = activeLegacyCall.current;
    if (!call) return;
    call.setMicrophoneEnabled(!muted);
    setMicrophoneMutedState(muted);
  }, [protocolMode]);

  const setCameraEnabled = useCallback(async (enabled: boolean): Promise<void> => {
    if (protocolMode === 'modern') {
      const activeCallId = modernCallIdRef.current;
      if (!activeCallId) return;
      try {
        const applied = await callNegotiator.current?.setCameraEnabled(activeCallId, enabled);
        if (!applied) throw new Error('Camera control is unavailable for this call.');
        const local = callNegotiator.current?.getStreams(activeCallId).local;
        setLocalCallStream(local);
        setCameraEnabledState(enabled);
      } catch (error) {
        setCameraEnabledState(false);
        setCallError(error instanceof Error ? error.message : 'Camera could not be changed.');
      }
      return;
    }
    const call = activeLegacyCall.current;
    if (!call || !call.localStream?.getVideoTracks().length) return;
    call.setCameraEnabled(enabled);
    setCameraEnabledState(enabled);
  }, [protocolMode]);

  // Add message to state
  // Setup chat listeners
  const setupChatListeners = (chatInstance: IChatE2EE, roomId: string) => {
    chatInstance.on('on-alice-join', () => {
      playBeep();
      setIsConnected(true);
    });

    chatInstance.on('on-alice-disconnect', () => {
      setIsConnected(false);
      if (callActiveRef.current && !modernCallIdRef.current) {
        void chatInstance.endCall().catch(() => undefined);
      }
    });

    // The SDK has already decrypted (and replay-checked) the message before
    // this fires — `msg.message` is plaintext.
    chatInstance.on('chat-message', (msg: any) => {
      const message = displayMessage(msg.sender, msg.message, 'received');
      addMessage(roomId, message);
      alertIncomingMessage(roomId || 'legacy', message.text);
    });

    chatInstance.on('call-added', (call: IE2ECall) => {
      setActiveCallRoomId(roomId);
      setCallActive(true);
      setIsIncomingCall(false);
      setupCallListeners(call);
    });

    chatInstance.on('call-invite', () => {
      void chatInstance.rejectCall().catch(() => undefined);
      setCallError('Calls need a checked contact. Older room invitations can’t be checked.');
    });

    chatInstance.on('call-state-changed', (update: CallLifecycleUpdate) => {
      setCallLifecycleState(update.state);
      setCallStatus(formatCallStatus(update.state));
      if (update.state === 'incoming') {
        activeCallRoomIdRef.current = roomId;
        setActiveCallRoomId(roomId);
        setCallActive(true);
      }
      if (['ended', 'verification-required', 'rejected', 'timeout', 'cancelled', 'no-peer', 'media-denied', 'media-failed', 'signaling-failed', 'ice-failed'].includes(update.state)) {
        if (update.state === 'timeout') deliverNotification({ kind: 'missed-call', conversationId: roomId || 'legacy' }, privacyPreferencesRef.current);
        if (activeCallRoomIdRef.current === roomId) activeCallRoomIdRef.current = undefined;
        setActiveCallRoomId(current => current === roomId ? undefined : current);
        setCallActive(false);
        setIsIncomingCall(false);
        setCallDuration(0);
      }
    });

    chatInstance.on('call-removed', () => {
      setActiveCallRoomId(current => current === roomId ? undefined : current);
      setCallActive(false);
      callActiveRef.current = false;
      setIsIncomingCall(false);
      setCallDuration(0);
      activeCallRoomIdRef.current = undefined;
      setActiveCallRoomId(undefined);
      clearCallMedia();
    });
  };

  // Setup call listeners
  const setupCallListeners = (call: IE2ECall) => {
    setupLegacyCallMedia(call);
    call.on('state-changed', async () => {
      const state = call.state;
      setCallStatus(state.charAt(0).toUpperCase() + state.slice(1));

      if (state === 'closed' || state === 'failed') {
        setCallActive(false);
        setIsIncomingCall(false);
        setCallDuration(0);
        setCallLifecycleState(state === 'failed' ? 'ice-failed' : 'ended');
        setCallStatus(state === 'failed' ? 'Connection Failed' : 'Call Ended');
        clearCallMedia();
      }
    });
  };

  const formatCallStatus = (state: CallLifecycleState): string => {
    const callStatusByState: Record<CallLifecycleState, string> = {
      idle: '',
      initiating: 'Initiating...',
      ringing: 'Ringing...',
      incoming: 'Incoming Call...',
      connecting: 'Connecting...',
      connected: 'Connected',
      ending: 'Ending...',
      ended: 'Call Ended',
      'verification-required': 'Check needed',
      rejected: 'Call Rejected',
      'no-peer': 'No Peer Available',
      'media-denied': 'Microphone Permission Denied',
      'media-failed': 'Call Media Failed',
      'signaling-failed': 'Signaling Failed',
      'ice-failed': 'Connection Failed',
      timeout: 'Call Timed Out',
      cancelled: 'Call Cancelled',
    };
    return callStatusByState[state] ?? '';
  };

  // Check for existing users
  const checkExistingUsers = async (chatInstance: IChatE2EE) => {
    try {
      const users = await chatInstance.getUsersInChannel();
      if (users && users.length > 1) {
        playBeep();
        setIsConnected(true);
      }
    } catch (err) {
      debugError('Peer availability check failed', err);
    }
  };

  // Remove contact. Order matters: the vault tombstone and the queued relay notice are written first, in one transaction,
  // so a crash or an offline device can never leave a removed chat that comes back or a relay that was never told.
  const [pendingRemovals, setPendingRemovals] = useState(0);
  const finishRemovals = useCallback(async (storage: BrowserSecureStorage): Promise<void> => {
    if (storage.isLocked()) return;
    const remaining = await drainRemovalOutbox(storage, (entry) => revokeContactRoute(storage, loadVodozemacBindings, entry)).catch(() => undefined);
    if (remaining !== undefined && historyVault.current === storage && !storage.isLocked()) setPendingRemovals(remaining);
  }, []);
  useEffect(() => {
    if (!vault || accountState !== 'ready') { setPendingRemovals(0); return undefined; }
    const attempt = () => { void finishRemovals(vault); };
    attempt();
    window.addEventListener('online', attempt);
    const timer = window.setInterval(() => { if (pendingRemovalsRef.current > 0) attempt(); }, 60_000);
    return () => { window.removeEventListener('online', attempt); window.clearInterval(timer); };
  }, [vault, accountState, finishRemovals]);
  const pendingRemovalsRef = useRef(pendingRemovals); pendingRemovalsRef.current = pendingRemovals;
  const removeContact = useCallback(async (roomId: string): Promise<void> => {
    const scope = plaintextSessionRef.current;
    if (!vault || vault.isLocked() || !scope?.isCurrent()) throw new Error('Unlock this device to remove a contact.');
    const descriptor = (await readConversationDescriptors(vault, false)).find((item) => item.roomId === roomId);
    if (!descriptor) return;
    const request = await readContactRemovalRequest(vault, roomId, descriptor.controlCapability);
    await removeConversationDescriptor(vault, roomId, request);
    if (request) setPendingRemovals((count) => count + 1);
    const live = roomStatesRef.current[roomId]?.conversation;
    if (live) await live.close(false).catch(() => undefined);
    if (selectedConnection.current?.roomId === roomId) selectedConnection.current = undefined;
    if (live && selectedConversation.current === live) selectedConversation.current = undefined;
    muxRoomIds.current.delete(roomId); muxDetails.current.delete(roomId);
    if (live) muxConversations.current.delete(live);
    await purgeRemovedConversation(vault, roomId, descriptor.remoteAddress);
    await purgeProductRecords(vault, roomId);
    if (roomId in muteTimesRef.current) setMuteTimes(await setChatMute(vault, roomId, 'off', Date.now()).catch(() => muteTimesRef.current));
    setUnreadCounts((current) => clearUnread(current, roomId));
    setRoomStates((current) => { const next = { ...current }; delete next[roomId]; return next; });
    // Gap 1: the removed chat's last event goes from memory and from the encrypted record at once.
    setChatList((current) => withoutRooms(current, [roomId]));
    await dropChatListEntry(vault, roomId).catch(() => undefined);
    setUnavailableConversations((items) => items.filter((item) => item.roomId !== roomId));
    if (openRoomRef.current === roomId) {
      setModern(null); setModernCallComposition(null); setModernCallId(undefined); setProtocolMode('legacy'); setChannelHash(''); setIsConnected(false);
    }
    if (historyVault.current === vault && scope.isCurrent()) await refreshConversations(vault);
    void finishRemovals(vault);
  }, [vault, finishRemovals]);

  const deleteChannel = useCallback(async () => {
    if (protocolMode === 'modern') {
      if (channelHash) await removeContact(channelHash);
      return;
    }
    if (!chat) return;
    try {
      await chat.delete();
      setIsConnected(false);
      setChannelHash('');
      if (channelHash) setRoomMessages(channelHash, []);
    } catch (err) {
      debugError('Conversation deletion failed', err);
      throw err;
    }
  }, [chat, channelHash, protocolMode, removeContact]);

  const refreshCallHistory = useCallback(async (): Promise<void> => {
    if (!vault || accountState !== 'ready') { setCallHistory([]); return; }
    const rooms = await Promise.all(savedConversations.filter((item) => !item.locallyArchived).map(async (item) => ({
      roomId: item.roomId, name: contactDisplayName(item.label, item.roomId, item.remoteDisplayName, item.localNickname),
      messages: await readMessages(vault, item.roomId).catch(() => []),
    })));
    setCallHistory(buildCallHistory(rooms));
  }, [vault, accountState, savedConversations]);
  useEffect(() => { if (accountState !== 'ready') setCallHistory([]); }, [accountState]);
  // Search: one saved chat's decrypted history, read on this device only while unlocked. Never fetched from the network.
  const readRoomHistory = useCallback((roomId: string): Promise<Message[]> =>
    readSearchHistory({ storage: vault, ready: accountState === 'ready', saved: savedConversations }, roomId), [vault, accountState, savedConversations]);
  useEffect(() => {
    let active = true;
    if (!vault || !channelHash || accountState !== 'ready') { setFileDetails({}); return undefined; }
    void readFileDetails(vault, channelHash).then((details) => { if (active) setFileDetails(details); }).catch(() => undefined);
    return () => { active = false; };
  }, [vault, channelHash, accountState]);
  const fileDetailsForReference = useCallback((reference: string): FileDetails | undefined => {
    try { return fileDetails[parseFileReference(reference).context.transferId]; } catch { return undefined; }
  }, [fileDetails]);
  const rememberFileDetailsForRoom = useCallback(async (roomId: string, reference: string, details: FileDetails): Promise<void> => {
    if (!vault || accountState !== 'ready') return;
    let transferId: string;
    try { transferId = parseFileReference(reference).context.transferId; } catch { return; }
    await rememberFileDetails(vault, { roomId, transferId, details });
    if (roomId === channelHash) setFileDetails((current) => ({ ...current, [transferId]: details }));
  }, [vault, accountState, channelHash]);

  // N1: mute times live in the encrypted vault; the old plain-localStorage list only seeds it once (as Always).
  useEffect(() => {
    let active = true;
    if (!vault || accountState !== 'ready') { setMuteTimes({}); return undefined; }
    void readMuteTimes(vault, privacyPreferencesRef.current.mutedConversations).then((times) => { if (active) setMuteTimes(times); }).catch(() => undefined);
    return () => { active = false; };
  }, [vault, accountState]);
  useEffect(() => {
    const now = Date.now();
    // Loaded or changed while the clock was behind: catch up once, then wait for the next end time.
    if (mutedRooms(muteTimes, muteClock).length !== mutedRooms(muteTimes, now).length) { setMuteClock(now); return undefined; }
    const next = nextMuteExpiry(muteTimes, now);
    if (next === undefined) return undefined;
    const timer = window.setTimeout(() => setMuteClock(Date.now()), Math.min(next - now + 50, 2_147_000_000));
    return () => window.clearTimeout(timer);
  }, [muteTimes, muteClock]);
  const setChatMuted = useCallback(async (roomId: string, choice: MuteChoice): Promise<void> => {
    if (!vault || accountState !== 'ready') return;
    setMuteTimes(await setChatMute(vault, roomId, choice, Date.now(), privacyPreferencesRef.current.mutedConversations));
  }, [vault, accountState]);
  // Gap 1: each chat's last event for the list, from the encrypted vault. Updated from every room's messages in
  // memory (incoming, sent, call events, a loaded history), so it follows exactly what this tab has seen.
  const [chatList, setChatList] = useState<ChatListSnapshot>({});
  const chatListLoadedFor = useRef<BrowserSecureStorage>();
  useEffect(() => {
    if (!vault || accountState !== 'ready') { chatListLoadedFor.current = undefined; setChatList({}); return undefined; }
    let active = true;
    void Promise.all([readChatList(vault), readRemovedRooms(vault)]).then(([saved, removed]) => {
      if (!active || vault.isLocked()) return;
      chatListLoadedFor.current = vault;
      // Rows that changed while the saved record was loading are merged, not lost.
      setChatList((current) => withoutRooms(mergeChatList(saved, current), removed));
    }).catch(() => undefined);
    return () => { active = false; };
  }, [vault, accountState]);
  useEffect(() => {
    if (!vault || accountState !== 'ready' || vault.isLocked()) return;
    const updates: Record<string, ChatListEntry | undefined> = {};
    for (const [roomId, room] of Object.entries(roomStates)) if (room.messages.length > 0) updates[roomId] = entryFromHistory(room.messages.slice(-20));
    setChatList((current) => mergeChatList(current, updates));
  }, [roomStates, vault, accountState]);
  // Writes are debounced; page hide and lock write the pending rows at once.
  const chatListPending = useRef<{ vault: BrowserSecureStorage; rows: ChatListSnapshot }>();
  const flushChatList = useCallback(async (): Promise<void> => {
    const pending = chatListPending.current;
    chatListPending.current = undefined;
    if (!pending || pending.vault.isLocked() || historyVault.current !== pending.vault) return;
    await saveChatList(pending.vault, pending.rows, await readRemovedRooms(pending.vault));
  }, []);
  flushChatListRef.current = flushChatList;
  useEffect(() => {
    if (!vault || accountState !== 'ready' || chatListLoadedFor.current !== vault || vault.isLocked()) return undefined;
    // Only rows of saved chats are written; a removed chat is never written back.
    const known = new Set(savedConversations.map((item) => item.roomId));
    const rows = Object.fromEntries(Object.entries(chatList).filter(([roomId]) => known.has(roomId)));
    if (Object.keys(rows).length === 0) return undefined;
    chatListPending.current = { vault, rows };
    const timer = window.setTimeout(() => { void flushChatList().catch(() => undefined); }, 250);
    return () => window.clearTimeout(timer);
  }, [chatList, savedConversations, vault, accountState, flushChatList]);
  useEffect(() => {
    const flush = () => { void flushChatList().catch(() => undefined); };
    const onHidden = () => { if (document.visibilityState === 'hidden') flush(); };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onHidden);
    return () => { window.removeEventListener('pagehide', flush); document.removeEventListener('visibilitychange', onHidden); };
  }, [flushChatList]);
  // Reading a chat clears its badge: when it is open and the page is visible, now or when the tab returns to the front.
  useEffect(() => {
    const clearIfSeen = () => { if (channelHash && document.visibilityState === 'visible') setUnreadCounts((current) => clearUnread(current, channelHash)); };
    clearIfSeen();
    document.addEventListener('visibilitychange', clearIfSeen);
    return () => document.removeEventListener('visibilitychange', clearIfSeen);
  }, [channelHash, unreadCounts]);
  // Unread counts live in the encrypted vault, so they survive reload and restart and vanish from memory on lock.
  const unreadLoadedFor = useRef<BrowserSecureStorage>();
  useEffect(() => {
    if (!vault || accountState !== 'ready') { unreadLoadedFor.current = undefined; setUnreadCounts({}); return undefined; }
    let active = true;
    void readUnread(vault).then((saved) => {
      if (!active) return;
      unreadLoadedFor.current = vault;
      // Messages that arrived while the saved counts were loading are added, not lost.
      setUnreadCounts((current) => sanitizeUnread(Object.fromEntries([...new Set([...Object.keys(saved), ...Object.keys(current)])].map((roomId) => [roomId, (saved[roomId] ?? 0) + (current[roomId] ?? 0)]))));
    });
    return () => { active = false; };
  }, [vault, accountState]);
  useEffect(() => {
    if (!vault || accountState !== 'ready' || unreadLoadedFor.current !== vault || vault.isLocked()) return;
    void writeUnread(vault, unreadCounts).catch(() => undefined);
  }, [unreadCounts, vault, accountState]);
  const unreadTotal = totalUnread(unreadCounts);
  useEffect(() => {
    const base = document.title.replace(/^\(\d+\+?\)\s/, '');
    document.title = tabTitle(base, unreadTotal);
    return () => { document.title = base; };
  }, [unreadTotal]);
  // Ask for browser notifications once, after the first chat exists, and only from a button the person presses.
  const OFFER_KEY = 'k3ncrypt:notification-offer:v1';
  const notificationPermission = (): NotificationPermission | 'unsupported' => typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
  const offered = (): boolean => { try { return localStorage.getItem(OFFER_KEY) === '1'; } catch { return true; } };
  const hasEstablishedChat = accountState === 'ready' && conversations.some((item) => item.bootstrapState === 'ESTABLISHED');
  const notificationOffer = !notificationOfferAnswered && shouldOfferNotificationPermission({ permission: notificationPermission(), hasChat: hasEstablishedChat, alreadyOffered: offered() });
  const answerNotificationOffer = useCallback(async (accept: boolean): Promise<void> => {
    try { localStorage.setItem(OFFER_KEY, '1'); } catch { /* the offer may repeat on a device with blocked storage */ }
    setNotificationOfferAnswered(true);
    if (accept && typeof Notification !== 'undefined') await Notification.requestPermission().catch(() => undefined);
  }, []);

  const backup = useMemo(() => accountState === 'ready' && vault && !vaultLocked ? createWebBackup(vault) : undefined, [accountState, vault, vaultLocked]);
  const value: ChatContextType = {
    unreadCounts,
    mutedChats,
    muteTimes,
    setChatMuted,
    chatList,
    notificationOffer,
    answerNotificationOffer,
    plaintextSession,
    chat,
    userId,
    channelHash,
    openingRoomId,
    pendingConversation,
    conversationOpenError,
    activeCallRoomId,
    messages,
    displayedMessages,
    isConnected,
    callActive,
    callStatus,
    callDuration,
    callLifecycleState,
    isIncomingCall,
    callMediaMode,
    callWasOutgoing,
    localCallStream,
    remoteCallStream,
    microphoneMuted,
    cameraEnabled,
    callError,
    protocolMode,
    ownFingerprint,
    contactIdentity,
    deviceLifecycleState,
    pendingDeviceEnrollment,
    pendingDeviceApproval,
    conversations,
    unavailableConversations,
    savedConversations,
    callHistory,
    refreshCallHistory,
    readRoomHistory,
    fileDetailsForReference,
    rememberFileDetails: rememberFileDetailsForRoom,
    savedContactVerification,
    orphanedConversationRecords,
    profileDisplayName,
    accountState,
    sessionError,
    sessionNote: displayedSessionNote,
    turnConfigured,
    backup,
    sessionHealth,
    syncStatus,
    privacyPreferences,
    permissionStatus,
    initializeChat,
    restoreSession,
    openConversation,
    createNewChannel,
    createModernChannel,
    joinModernChannel,
    verifyContact,
    unverifyContact,
    acceptChangedIdentity,
    prepareVerifiedSessionRenewal,
    requestDeviceEnrollment,
    approveDeviceEnrollment,
    rejectDeviceEnrollment,
    confirmDeviceEnrollment,
    revokeDevice,
    joinChannel,
    sendMessage,
    retryMessage,
    startCall,
    startVideoCall,
    acceptCall,
    rejectCall,
    cancelCall,
    endCall,
    setMicrophoneMuted,
    setCameraEnabled,
    addMessage,
    setCallDuration,
    deleteChannel,
    removeContact,
    pendingRemovals,
    updateProfileDisplayName,
    setContactNickname,
    setPendingInvitationDismissed,
    setConversationArchived,
    updatePrivacyPreferences,
    lockNow,
    refreshPermissionStatus,
    attachmentRequestHeaders,
    fileTransferBinding,
    sendMessageForRoom,
    fileTransferBindingForRoom,
    attachmentRequestHeadersForRoom,
  };

  return <ChatContext.Provider value={value}>{children}</ChatContext.Provider>;
};

// Custom hook to use chat context
export const useChat = (): ChatContextType => {
  const context = useContext(ChatContext);
  if (!context) {
    throw new Error('useChat must be used within ChatProvider');
  }
  return context;
};
