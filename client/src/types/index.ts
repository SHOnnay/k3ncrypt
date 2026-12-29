/**
 * Type definitions for Chat E2EE application
 */

import type { IChatE2EE } from '@chat-e2ee/service';
import type { CallLifecycleState } from '@chat-e2ee/service';
import type { StoredContactIdentity, EnrollmentRequest, EnrollmentApprovalPacket, LifecycleStateSnapshot } from '@chat-e2ee/service';
import type { ConversationDescriptor } from '../product/sessionStore';
import type { PrivacyPreferences } from '../product/preferences';

// Message type
export interface Message {
  id: string;
  sender: string;
  text: string;
  type: 'sent' | 'received';
  timestamp: Date;
  callEvent?: import('../product/callHistory').LocalCallEvent;
  delivery?: 'pending' | 'accepted' | 'failed' | 'held';
  /** Relay receipt only; never implies recipient acceptance or a read receipt. */
  relayAccepted?: boolean;
  media?: { kind: 'image' | 'file' | 'voice' | 'video'; mimeType?: string; size?: number; reference?: string };
}

// Setup view states
export type SetupView = 'initial' | 'create' | 'join';

// A freshly created invitation: a public room id + a client-generated secret
// that is only ever shared via the URL fragment, never sent to the server.
export interface InviteInfo {
  roomId: string;
  secret: string;
  controlCapability: string;
  link: string;
  absoluteLink: string | undefined;
}

// Chat app state
export interface AppState {
  chat: IChatE2EE | null;
  userId: string;
  channelHash: string;
  setupView: SetupView;
  messages: Message[];
  isConnected: boolean;
  callActive: boolean;
}

// Chat context type
export interface ChatContextType {
  // Opaque lifetime for transient plaintext UI resources, never authorization.
  plaintextSession?: { readonly isCurrent: () => boolean };
  // State
  chat: IChatE2EE | null;
  userId: string;
  channelHash: string;
  /** Web gap 5: the saved chat shown while it opens, when no other chat is on screen (none joined yet, or only your own unanswered invitation). */
  openingRoomId?: string;
  pendingConversation?: { roomId: string; operationId: number; fallback?: boolean };
  conversationOpenError?: { roomId: string; operationId: number; code: import('../product/safeDiagnostics').SafeDiagnosticCode };
  activeCallRoomId?: string;
  messages: Message[];
  /** Web gap 5: the list of the chat on screen, which may be one still opening (openingRoomId). */
  displayedMessages?: Message[];
  isConnected: boolean;
  callActive: boolean;
  callStatus: string;
  callDuration: number;
  callLifecycleState: CallLifecycleState;
  isIncomingCall: boolean;
  callMediaMode: 'audio' | 'video';
  /** Calls milestone 2: whether the last call was started here (for "No answer" and Retry). */
  callWasOutgoing?: boolean;
  localCallStream?: MediaStream;
  remoteCallStream?: MediaStream;
  microphoneMuted: boolean;
  cameraEnabled: boolean;
  callError?: string;
  protocolMode: 'legacy' | 'modern';
  ownFingerprint?: string;
  contactIdentity?: StoredContactIdentity;
  deviceLifecycleState?: LifecycleStateSnapshot;
  pendingDeviceEnrollment?: EnrollmentRequest;
  pendingDeviceApproval?: EnrollmentApprovalPacket;
  conversations: ConversationDescriptor[];
  /** List presentation includes unavailable/archived descriptors; never admission or trust authority. */
  savedConversations: ConversationDescriptor[];
  /** UX A8: calls across saved chats, newest first, from local encrypted history. Empty while locked. */
  callHistory?: import('../product/callHistory').CallHistoryEntry[];
  refreshCallHistory?: () => Promise<void>;
  /** Search: one saved chat's local decrypted history while unlocked; empty when locked or unknown. */
  readRoomHistory?: (roomId: string) => Promise<Message[]>;
  /** UX A9: names and types of files in the open chat, keyed by transfer ID; remembered locally, encrypted. */
  fileDetailsForReference?: (reference: string) => import('../product/fileDetails').FileDetails | undefined;
  rememberFileDetails?: (roomId: string, reference: string, details: import('../product/fileDetails').FileDetails) => Promise<void>;
  savedContactVerification: Record<string, 'verified' | 'unverified' | 'review-required' | 'unknown'>;
  unavailableConversations: import('../product/conversationEligibility').ConversationDiagnostic[];
  orphanedConversationRecords?: { roomIds: string[]; truncated: boolean; available: boolean };
  profileDisplayName: string;
  accountState: 'checking' | 'new' | 'locked' | 'ready';
  sessionError?: string;
  /** K3-307/K3-308: a quiet note in the open chat ("Secure session renewed", or "Ask … to update"). Never a trust change. */
  sessionNote?: string;
  /** True once the relay has handed out a real TURN server; "Always relay calls" is hidden until then. */
  turnConfigured?: boolean;
  /** Backup v1 export, only while the vault is unlocked. A narrow surface, never the vault itself. No restore (K3-308). */
  backup?: import('../product/backupExport').WebBackup;
  sessionHealth: 'healthy' | 'unhealthy' | 'renewal-pending';
  syncStatus: 'unavailable' | 'recovering' | 'ready' | 'blocked';
  privacyPreferences: PrivacyPreferences;
  permissionStatus: { microphone: PermissionState | 'unknown'; camera: PermissionState | 'unknown' };

  /** N1: unread messages per chat (this session), chats muted on this device (encrypted), and the one-time notification offer. */
  unreadCounts?: Readonly<Record<string, number>>;
  /** Chats muted right now (a timed mute that has ended is not listed). */
  mutedChats?: readonly string[];
  /** Mute end time per chat: a number is when it ends, `null` is Always. Encrypted vault, in memory while unlocked. */
  muteTimes?: import('../product/mutedChats').MuteTimes;
  setChatMuted?: (roomId: string, choice: import('../product/mutedChats').MuteChoice) => Promise<void>;
  /** Gap 1: each chat's last event for the list (encrypted vault, in memory while unlocked). */
  chatList?: import('../product/chatListSnapshot').ChatListSnapshot;
  notificationOffer?: boolean;
  answerNotificationOffer?: (accept: boolean) => Promise<void>;

  // Methods
  initializeChat: () => Promise<void>;
  /** onProgress reports the unlock phase for the unlock screen (UX A11). */
  restoreSession: (passphrase: string, onProgress?: (phase: import('../content/copy').UnlockPhase) => void) => Promise<void>;
  openConversation: (roomId: string) => Promise<void>;
  createNewChannel: () => Promise<InviteInfo>;
  createModernChannel: (passphrase: string, displayName?: string) => Promise<string>;
  joinModernChannel: (invitation: import('../utils/urlHash').ParsedModernInvite, passphrase: string, displayName?: string) => Promise<void>;
  verifyContact: () => Promise<void>;
  unverifyContact: () => Promise<void>;
  acceptChangedIdentity: () => Promise<void>;
  prepareVerifiedSessionRenewal: () => Promise<void>;
  requestDeviceEnrollment: (deviceId: string, publicIdentityReference: string, algorithm: string) => Promise<void>;
  approveDeviceEnrollment: () => Promise<void>;
  rejectDeviceEnrollment: () => Promise<void>;
  confirmDeviceEnrollment: () => Promise<void>;
  revokeDevice: (deviceId: string) => Promise<void>;
  joinChannel: (roomId: string, secret: string, controlCapability: string) => Promise<void>;
  /** `roomId` defaults to the open chat. While that chat is still joining, the text waits and is sent once it joins. */
  sendMessage: (text: string, roomId?: string) => Promise<void>;
  retryMessage: (messageId: string) => Promise<void>;
  startCall: () => Promise<void>;
  startVideoCall: () => Promise<void>;
  acceptCall: () => Promise<void>;
  rejectCall: () => Promise<void>;
  cancelCall: () => Promise<void>;
  endCall: () => Promise<void>;
  setMicrophoneMuted: (muted: boolean) => void;
  setCameraEnabled: (enabled: boolean) => Promise<void>;
  addMessage: (roomId: string, message: Message) => void;
  setCallDuration: (duration: number) => void;
  deleteChannel: () => Promise<void>;
  /** Remove contact: local tombstone and purge now; the relay is told from a durable outbox. */
  removeContact?: (roomId: string) => Promise<void>;
  /** Removed contacts the relay has not confirmed yet. */
  pendingRemovals?: number;
  updateProfileDisplayName: (name: string) => Promise<void>;
  setContactNickname: (roomId: string, nickname: string) => Promise<void>;
  setPendingInvitationDismissed: (roomId: string, dismissed: boolean) => Promise<void>;
  setConversationArchived: (roomId: string, archived: boolean) => Promise<void>;
  updatePrivacyPreferences: (next: Partial<PrivacyPreferences>) => void;
  /** Locks this tab's vault now and returns to the locked account screen. Optional so older test doubles still type-check. */
  lockNow?: () => Promise<void>;
  refreshPermissionStatus: () => Promise<void>;
  fileTransferBinding: (verified: boolean) => Promise<import('@chat-e2ee/service').FileBinding>;
  attachmentRequestHeaders: (operation?: 'attachment:create' | 'attachment:read' | 'attachment:write' | 'attachment:delete') => Promise<Record<string, string>>;
  sendMessageForRoom: (roomId: string, text: string) => Promise<void>;
  fileTransferBindingForRoom: (roomId: string, verified: boolean, refresh?: boolean) => Promise<import('@chat-e2ee/service').FileBinding>;
  attachmentRequestHeadersForRoom: (roomId: string, operation?: 'attachment:create' | 'attachment:read' | 'attachment:write' | 'attachment:delete') => Promise<Record<string, string>>;
}

// Common component props
export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'danger';
  size?: 'tiny' | 'small' | 'medium' | 'large';
  icon?: boolean;
  circle?: boolean;
  children: React.ReactNode;
}

export interface InputProps {
  id?: string;
  label?: string;
  placeholder?: string;
  value: string;
  onChange: (value: string) => void;
  readOnly?: boolean;
  type?: string;
  className?: string;
}

// Setup overlay props
export interface SetupOverlayProps {
  setupView: SetupView;
  onViewChange: (view: SetupView) => void;
  onChannelJoin: (roomId: string, secret: string, controlCapability: string) => Promise<void>;
  status?: string;
}
