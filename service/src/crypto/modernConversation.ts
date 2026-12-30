import { checkRequired, numberChanged } from '../utils/checkErrors';
import { PendingSignals } from '../calls/pendingSignals';
import { parseFileReference, sameBinding } from '../files/protocol';
import { testDiagnosticsEnabled } from '../utils/testDiagnostics';
import type { CallRelayIceServer, EncryptedEnvelope, InboundTransportDecision, PermanentInboundRejectionReason, SecureRecordUpdate, SecureStorage, TransportManager } from '../core/contracts';
import { VODOZEMAC_ENVELOPE_VERSION, VODOZEMAC_STRATEGY_ID } from '../core/vodozemacCryptoSession';
import { claimVodozemacOneTimeKey, fetchVodozemacBundle, publishVodozemacBundle, renewVodozemacBundle, fetchAuthenticatedRoutingIdentity, replenishAuthenticatedPrekeys, type RoutingRequestAuthority } from '../api/prekeys';
import { deleteLink } from '../api/links';
import { ContactIdentityRegistry, type StoredContactIdentity } from '../identity/contactIdentityRegistry';
import { fingerprintVodozemacIdentity, type VodozemacPublicIdentity } from '../identity/vodozemacIdentity';
import { validateVodozemacPublicBundle } from '../identity/vodozemacBundle';
import { DefaultTransportManager } from '../transports/transportManager';
import { RoomTransportChannel } from '../transports/roomTransportChannel';
import { DeliveryCoordinator, STORED_RESEND_DELAYS_MS } from '../delivery/deliveryCoordinator';
import { RelayPathAdapter } from '../transports/relayPathAdapter';
import { JOIN_INTRODUCTION_FEATURE, SocketIoRelayTransport, type SubscriptionType } from '../transports/socketIoRelayTransport';
import { advertisedRelayFeatures, mayWriteSessionStart } from './sessionStartGuard';
import { Logger } from '../utils/logger';
import { AsyncMutex } from '../utils/asyncMutex';
import { ConversationModeStore } from './conversationMode';
import { OpenedSessionConflict, VodozemacRuntime, type OutboundSessionInitialization, type VodozemacBindingsLoader } from './vodozemacRuntime';
import { VodozemacBoundaryError } from './vodozemacErrors';
import { createAuthenticatedCallComposition, type AuthenticatedCallComposition } from '../calls/composition';
import { VerifiedCallIdentityVerifier } from '../calls/signalBinding';
import { ROOM_CALL_SIGNAL_V2_FEATURE } from '../calls/callSecurityPolicy';
import type { CallParticipant } from '../calls/contracts';
import { AuthenticatedDeviceControlChannel, SecureStorageDeviceLifecyclePersistence, type DeviceControlMessage } from '../devices/runtime';
import { DeviceTrustEnforcer, TrustStateEventCoordinator, type DeviceTrustDecision, type TrustStateEvent } from '../devices/trust';
import { DeviceLifecycleService, createEnrollmentRequest, createRevocationConfirmation, type AuthenticatedDeviceContext, type DeviceAuthorization, type EnrollmentRequest, type LifecycleStateSnapshot } from '../devices/lifecycle';
import { AuthenticatedDeviceJoinService, type EnrollmentApprovalPacket } from '../devices/join';
import { createDeviceList } from '../devices/deviceList';
import { createDeviceEntry } from '../devices/deviceIdentity';
import { RuntimeSyncController } from '../sync/runtime';
import { envelopeIdForEnvelope, validatedOlmMessage } from '../delivery/envelopeIdentity';
import type { SyncPersistence, SyncAuthorization } from '../sync/contracts';
import { AuthenticatedSyncTransport, type SyncSessionBinding } from '../sync/authenticatedTransport';
import { DeviceContextAuthority } from '../devices/authenticatedContext';
import { SocketSyncRelay } from '../sync/relay';
import { configContext } from '../configContext';
import { SecureSyncPersistence } from '../sync/persistence';
import { GroupSecurityRuntime } from '../groups/runtime';
import { SecureStorageGroupRuntimeAdapter } from '../groups/persistence';
import { createProductionRecoveryRuntime } from '../recovery/production';
import type { RecoveryRuntime } from '../recovery/runtime';
import { DeviceProofClient } from '../devices/deviceProofClient';
import { SignalProofReserve } from '../devices/signalProofReserve';
import { ensureDeviceRegistered } from '../devices/registration';
import { signEnrollmentEvent, type EnrollmentEvent } from '../devices/trustProtocol';
import makeRequest from '../api/client';
import { fromBase64Url, toBase64Url } from './base64url';
import { decodeRoomMessage, encodeRoomMessageV1, MAX_USER_MESSAGE_UTF8_BYTES, RoomMessageDecodeError, roomMessageCommitment, roomMessageEventId, ROOM_MESSAGE_V1_DOMAIN, ROOM_MESSAGE_V1_FEATURE, type RoomMessageKind } from './roomMessageV1';
import { prepareRoomMessageVersionFloorGuard, prepareRoomMessageVersionFloorRaise, readRoomMessageVersionFloor } from './roomMessageVersionFloor';

const OUTBOX_RECORD = 'modern-outbox';
const SEEN_RECORD = 'modern-seen';
const M1_SEEN_RECORD = 'modern-seen-m1-v1';
const INBOUND_FAILURE_RECORD = 'modern-inbound-failure-v1';
/** Attempts before a ciphertext that the established session cannot open is quarantined (counted durably). */
export const UNDECRYPTABLE_ATTEMPTS = 3;
export const UNDECRYPTABLE_NOTICE = 'Couldn’t decrypt one message. Ask them to send it again.';
const ROOM_MESSAGE_SEEN_RECORD = 'modern-seen-room-message-v1';
const PUBLICATION_RECORD = 'modern-publication';
const SESSION_AUDIT_RECORD = 'conversation-session-audit';
const SESSION_RENEWAL_RECORD = 'conversation-session-renewal';
import { REPAIR_ANSWER_WAIT_MS, REPAIR_NONCE_GRACE_MS, RESEND_MAX_AGE_MS, RESEND_MAX_MESSAGES, SESSION_ARCHIVE_RECORD, SESSION_REPAIR_RECORD, SESSION_REPAIR_REPLAY_RECORD, SESSION_RENEWED_NOTE, afterHandedOver, afterOtherSession, afterPerson, afterRefusal, beginRepairRequest, currentTrouble, decideRepair, encodeRepairState, gaveUp, isPreKeyWire, mayAsk, mayHonourRequest, onUndecryptable, parseRepairState, readSessionArchive, repairEligible, repairWanted, senderKeyOfPreKeyWire, sessionRepairRollout, settledState, withdrawRequest, withoutPendingRequest, type ArchivedSession, type SessionRepairState, type StoredRequest } from './sessionRepair';
import { currentJustAnswered, placeHonoured, placeKeptSession, placeNewSession, placeOnCurrent, readableArchive, type PlacedSession, type SessionPlaces } from './sessionPlaces';
import { canonicalRepairRequest, parseRepairRequest, REPAIR_REQUEST_CLOCK_SKEW_MS, REPAIR_REQUEST_MAX_LIFETIME_MS, verifyRepairRequest } from './sessionRepairRequest';
/** Check LOW (K3-308): cap on pinned-key reads triggered by repair requests, per chat per hour (as Android). */
const PINNED_KEY_READS_PER_HOUR = 6;
const RESEND_RETRY_MS = 60_000;
const EVENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const JOIN_INTRODUCTION_RECORD = 'conversation-join-introduction';
const JOIN_INTRODUCTION_SEEN_RECORD = 'conversation-join-introduction-seen';
const JOIN_INTRODUCTION_MAGIC = new Uint8Array([0x00, 0x4b, 0x33, 0x4e, 0x43, 0x49, 0x01]);
const MAX_PENDING = 32;
const MAX_SEEN = 1024;
/** Each replay page is bounded; exact evidence is segmented without eviction. */
const REPLAY_SEGMENT_CAPACITY = 256;
type SessionAudit = {
    version: 1;
    classification: 'unused-outbound' | 'retired-unused-outbound' | 'retired-for-repair' | 'session-with-message-history' | 'active-established' | 'legacy-unclassified';
    direction?: 'outbound' | 'inbound';
    origin?: 'join' | 'first-message';
};
type SessionRenewal = { version: 1; previousSessionId: string; clientId?: string };
type JoinIntroduction = {
    version: 1;
    type: 'join-introduction';
    eventId: string;
    conversationId: string;
    senderAddress: string;
    identityCommitment: string;
    createdAt: number;
    signature: string;
};
type JoinIntroductionRecord = {
    version: 1;
    recipientAddress: string;
    recipientIdentityCommitment: string;
    envelope?: EncryptedEnvelope;
    clientId?: string;
    senderOrigin?: SenderOriginMetadata;
    roomMessageVersion?: 1;
    invitationId?: string;
    state?: 'PENDING_LOCAL' | 'PENDING_REMOTE' | 'ESTABLISHED' | 'FAILED_OR_UNSUPPORTED';
    relayId?: string;
    authenticatedCapabilities?: readonly ['join-introduction-v1', 'room-message-v1'];
};
export interface SignedModernInvitation {
    version: 2;
    type: 'k3ncrypt-first-contact-invitation';
    invitationId: string;
    roomId: string;
    controlCapability: string;
    inviterAddress: string;
    identityCommitment: string;
    capabilities: readonly ['join-introduction-v1', 'room-message-v1'];
    createdAt: number;
    expiresAt: number;
    signature: string;
}
type UnsignedModernInvitation = Omit<SignedModernInvitation, 'signature'>;
const INVITATION_DOMAIN = 'K3NCRYPT_FIRST_CONTACT_INVITATION_V2\0';
const canonicalInvitation = (event: UnsignedModernInvitation): Uint8Array => encoder.encode(`${INVITATION_DOMAIN}${JSON.stringify(event)}`);
/** A normal (not pre-key) message arrived while there is no session and no archived session opens it. */
/** K3-308 test builds only: the request shapes the test page can send (owner rows 2-6). */
export type TestOnlyRepairMode = 'valid' | 'bad-signature' | 'unsigned' | 'repeat-last';
const TEST_ONLY_REPAIR_MODES: readonly string[] = ['valid', 'bad-signature', 'unsigned', 'repeat-last'];
class NoSessionForMessage extends Error { constructor() { super('No session for a normal message.'); } }
const canonicalSignatureEncoding = (signature: string): string => signature.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
const parseSessionRenewal = (bytes: ArrayBuffer | undefined): SessionRenewal | undefined => {
    if (!bytes) return undefined;
    const value: unknown = JSON.parse(decoder.decode(bytes));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Session renewal state is invalid.');
    const item = value as Record<string, unknown>;
    if (item.version !== 1 || typeof item.previousSessionId !== 'string' || !item.previousSessionId ||
        (item.clientId !== undefined && (typeof item.clientId !== 'string' || !item.clientId))) throw new Error('Session renewal state is invalid.');
    return item as SessionRenewal;
};

const parseSessionAudit = (bytes: ArrayBuffer | undefined): SessionAudit | undefined => {
    if (!bytes) return undefined;
    const value = JSON.parse(decoder.decode(bytes)) as SessionAudit;
    if (!value || value.version !== 1 ||
        !['unused-outbound', 'retired-unused-outbound', 'retired-for-repair', 'session-with-message-history', 'active-established', 'legacy-unclassified'].includes(value.classification) ||
        (value.direction !== undefined && value.direction !== 'outbound' && value.direction !== 'inbound') ||
        (value.origin !== undefined && value.origin !== 'join' && value.origin !== 'first-message')) {
        throw new Error('Conversation session audit record is invalid.');
    }
    return value;
};
const TAB_LEASE_MS = 15_000;
/** One refresh period of a live tab, plus margin. */
export const STALE_LEASE_WATCH_MS = TAB_LEASE_MS / 3 + 1_000;

/**
 * Another tab's lease seen twice, STALE_LEASE_WATCH_MS apart: 'live' only if it was refreshed (another tab really holds
 * the conversation); unchanged, expired or gone means the tab is dead and this tab may take over.
 */
export const staleTabLease = (first: string | null, second: string | null, self: string, now: number): 'live' | 'stale' => {
    if (!second) return 'stale';
    const [owner, expires] = second.split(':');
    if (owner === self || !(Number(expires) > now)) return 'stale';
    return second !== first ? 'live' : 'stale';
};
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const strictMessageDecoder = new TextDecoder('utf-8', { fatal: true });
const startsWithBytes = (value: Uint8Array, prefix: Uint8Array): boolean =>
    value.byteLength >= prefix.byteLength && prefix.every((byte, index) => value[index] === byte);

interface SenderOriginMetadata { version: 1; basis: 'durable-commit'; }
const SENDER_ORIGIN: SenderOriginMetadata = Object.freeze({ version: 1, basis: 'durable-commit' });
/** `requiresVerifiedContact` is local outbox metadata only; it never leaves this device. */
interface PendingEnvelope { envelope: EncryptedEnvelope; relayId?: string; sentAt?: number; storedResends?: number; clientId?: string; senderOrigin?: SenderOriginMetadata; roomMessageVersion?: 1; recipientIdentityReference?: string; terminallyRejected?: true; heldNotSentSecurely?: true; requiresVerifiedContact?: true;
    /** K3-308: the content-free first message of a renewed session (never shown); when it was queued. */
    sessionStartedAt?: number;
    /** K3-308 re-send set: `envelope` belongs to a retired session; encrypt again from local history before submitting. */
    encryptAgain?: true; }
/** K3-308: an outbound message of this chat as local history holds it: the exact text that was sent. */
export interface ResendableMessage { readonly clientId: string; readonly text: string; readonly sentAt: number; }
export interface ResendSource {
    /** This chat's outbound messages, from local history. */
    history(): Promise<readonly ResendableMessage[]>;
    /** Undelivered items that are not in history (a shared profile) left the queue with the old session. */
    onDropped?(): void;
}
/** K3-308: what the chat should tell the person while a repair cannot be asked for. */
/** `needs-invitation` (K3-304): asked 7 days ago without an answer; this device stopped trying by itself. */
export type SessionRepairNotice = 'peer-needs-update' | 'needs-invitation';
interface PublicationMarker { version: 1; roomId: string; address?: string; routingProof?: string; }
export interface ModernConnectionDetails {
    ownFingerprint: string;
    ownAddress: string;
    contact?: StoredContactIdentity;
    signedInvitation?: SignedModernInvitation;
}
export type DeviceControlEvent = DeviceControlMessage;

class PermanentInboundRejection extends Error {
    constructor(readonly reasonClass: PermanentInboundRejectionReason, detail = 'Inbound message is permanently not accepted.') { super(detail); this.name = 'PermanentInboundRejection'; }
}

type InboundDiagnosticStage = 'received' | 'parsed' | 'session-found' | 'decrypted' | 'frame-parsed' | 'persisted' | 'acknowledged';
type InboundDiagnosticEvent = {
    conversationId: string;
    stage: InboundDiagnosticStage;
    senderFingerprintHash?: string;
    receiverFingerprintHash?: string;
    failureCategory?: string;
};
type InboundMessageAcceptancePlan = {
    updates: readonly SecureRecordUpdate[];
    afterCommit?: () => void | Promise<void>;
};

const testOnlyDeliveryStage = (stage: string): void => {
    const diagnostic = globalThis as typeof globalThis & {
        __K3NCRYPT_TEST_ONLY_DIAGNOSTICS__?: boolean;
        __k3ncryptDeliveryStages?: Array<{ stage: string; reached: boolean }>;
    };
    if (!testDiagnosticsEnabled()) return;
    const events = diagnostic.__k3ncryptDeliveryStages ??= [];
    events.push({ stage, reached: true });
    if (events.length > 100) events.shift();
};

const testOnlyMessageFlow = (eventId: string, roomId: string, stage: string, details: { relayId?: string; state?: string; failureCategory?: string } = {}): void => {
    const diagnostic = globalThis as typeof globalThis & {
        __K3NCRYPT_TEST_ONLY_DIAGNOSTICS__?: boolean;
        __K3NCRYPT_NEXT_MESSAGE_EVENT_ID__?: string;
        __k3ncryptMessageFlowEvents?: Array<{ eventId: string; roomId: string; stage: string; relayId?: string; state?: string; failureCategory?: string }>;
        __K3NCRYPT_RECORD_MESSAGE_FLOW__?: (event: { eventId: string; roomId: string; stage: string; relayId?: string; state?: string; failureCategory?: string }) => void;
    };
    if (!testDiagnosticsEnabled() || !/^[0-9a-f-]{36}$/i.test(eventId) || !/^[0-9a-f-]{36}$/i.test(roomId)) return;
    const event = { eventId, roomId, stage, ...details };
    const events = diagnostic.__k3ncryptMessageFlowEvents ??= [];
    events.push(event);
    if (events.length > 256) events.splice(0, events.length - 256);
    diagnostic.__K3NCRYPT_RECORD_MESSAGE_FLOW__?.(event);
};

const testOnlyNextMessageEventId = (): string | undefined => {
    const diagnostic = globalThis as typeof globalThis & { __K3NCRYPT_NEXT_MESSAGE_EVENT_ID__?: string };
    const eventId = diagnostic.__K3NCRYPT_NEXT_MESSAGE_EVENT_ID__;
    if (!testDiagnosticsEnabled() || !eventId || !/^[0-9a-f-]{36}$/i.test(eventId)) return undefined;
    delete diagnostic.__K3NCRYPT_NEXT_MESSAGE_EVENT_ID__;
    return eventId;
};

const testOnlyCallSignalStage = (stage: 'signal-received' | 'trust-check-passed' | 'signal-decrypt-started' | 'signal-decrypted' | 'call-signal-accepted' | 'call-listener-unavailable' | 'call-listener-unavailable-held' | 'call-signal-replayed' | 'signal-handler-rejected'): void => {
    const diagnostic = globalThis as typeof globalThis & {
        __K3NCRYPT_TEST_ONLY_DIAGNOSTICS__?: boolean;
        __k3ncryptCallSignalStages?: string[];
    };
    if (!testDiagnosticsEnabled()) return;
    const stages = diagnostic.__k3ncryptCallSignalStages ??= [];
    stages.push(stage);
    if (stages.length > 32) stages.shift();
    console.info(`k3ncrypt-call-stage:${stage}`);
};

const asBytes = (value: unknown): ArrayBuffer => encoder.encode(JSON.stringify(value)).buffer as ArrayBuffer;
const isSenderOriginMetadata = (value: unknown): value is SenderOriginMetadata => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const item = value as Record<string, unknown>;
    return Object.keys(item).sort().join(',') === 'basis,version' && item.version === 1 && item.basis === 'durable-commit';
};
const parseList = <T>(bytes: ArrayBuffer | undefined): T[] => {
    if (!bytes) return [];
    const value = JSON.parse(decoder.decode(bytes));
    if (!Array.isArray(value)) throw new Error('Modern delivery state is invalid.');
    return value as T[];
};

const parseM1Seen = (bytes: ArrayBuffer | undefined): string[] => {
    if (!bytes) return [];
    const value: unknown = JSON.parse(decoder.decode(bytes));
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).sort().join(',') !== 'ids,version' ||
        (value as { version?: unknown }).version !== 1 || !Array.isArray((value as { ids?: unknown }).ids) ||
        (value as { ids: unknown[] }).ids.some((item) => typeof item !== 'string' || !/^v1:[0-9a-f]{64}$/.test(item))) {
        throw new Error('Modern M1 replay state is invalid.');
    }
    return (value as { ids: string[] }).ids;
};

type ReplayRoot = { version: 2; segmentCount: number; entryCount: number };
type ReplayState<T> = { items: T[]; rootBytes?: ArrayBuffer; segmentCount: number; lastSegmentBytes?: ArrayBuffer; legacy: boolean };
const parseReplayRoot = (bytes: ArrayBuffer | undefined): ReplayRoot | undefined => {
    if (!bytes) return undefined;
    const value: unknown = JSON.parse(decoder.decode(bytes));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Modern replay index is invalid.');
    const item = value as Record<string, unknown>;
    if (Object.keys(item).sort().join(',') !== 'entryCount,segmentCount,version' || item.version !== 2 ||
        !Number.isSafeInteger(item.segmentCount) || (item.segmentCount as number) < 0 ||
        !Number.isSafeInteger(item.entryCount) || (item.entryCount as number) < 0 ||
        ((item.segmentCount as number) === 0) !== ((item.entryCount as number) === 0)) throw new Error('Modern replay index is invalid.');
    return item as ReplayRoot;
};
const replaySegmentId = (roomId: string, index: number): string => `${roomId}:replay:${index}`;
const parseReplaySegment = <T>(bytes: ArrayBuffer | undefined, parseEntry: (value: unknown) => value is T): T[] => {
    if (!bytes) throw new Error('Modern replay segment is missing.');
    const value: unknown = JSON.parse(decoder.decode(bytes));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Modern replay segment is invalid.');
    const item = value as Record<string, unknown>;
    if (Object.keys(item).sort().join(',') !== 'entries,version' || item.version !== 1 || !Array.isArray(item.entries) ||
        item.entries.length < 1 || item.entries.length > REPLAY_SEGMENT_CAPACITY || item.entries.some((entry) => !parseEntry(entry))) throw new Error('Modern replay segment is invalid.');
    return item.entries as T[];
};
const isM1ReplayEntry = (value: unknown): value is string => typeof value === 'string' && /^v1:[0-9a-f]{64}$/.test(value);
const isRoomMessageReplayEntry = (value: unknown): value is RoomMessageSeenEvent => !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join(',') === 'commitment,id' && typeof (value as RoomMessageSeenEvent).id === 'string' &&
    /^v1:[0-9a-f]{64}$/.test((value as RoomMessageSeenEvent).id) && typeof (value as RoomMessageSeenEvent).commitment === 'string' &&
    /^v1:[0-9a-f]{64}$/.test((value as RoomMessageSeenEvent).commitment);
const loadReplayState = async <T>(storage: SecureStorage, recordType: string, roomId: string, parseLegacy: (bytes: ArrayBuffer | undefined) => T[], parseEntry: (value: unknown) => value is T): Promise<ReplayState<T>> => {
    const rootBytes = await storage.read(recordType, roomId);
    if (!rootBytes) return { items: [], rootBytes, segmentCount: 0, legacy: false };
    let root: ReplayRoot | undefined;
    try { root = parseReplayRoot(rootBytes); } catch { /* A v1 list uses the same record address. */ }
    if (!root) return { items: parseLegacy(rootBytes), rootBytes, segmentCount: 0, legacy: true };
    const pages = await Promise.all(Array.from({ length: root.segmentCount }, (_, index) => storage.read(recordType, replaySegmentId(roomId, index))));
    const items = pages.flatMap((page) => parseReplaySegment(page, parseEntry));
    if (items.length !== root.entryCount) throw new Error('Modern replay index count does not match its segments.');
    return { items, rootBytes, segmentCount: root.segmentCount, lastSegmentBytes: pages.at(-1), legacy: false };
};
const prepareReplayAppend = <T>(recordType: string, roomId: string, state: ReplayState<T>, additions: readonly T[]): SecureRecordUpdate[] => {
    const all = [...state.items, ...additions];
    const updates: SecureRecordUpdate[] = [];
    if (state.legacy) {
        for (let offset = 0, index = 0; offset < all.length; offset += REPLAY_SEGMENT_CAPACITY, index += 1) {
            updates.push({ recordType, recordId: replaySegmentId(roomId, index), expected: undefined,
                next: asBytes({ version: 1, entries: all.slice(offset, offset + REPLAY_SEGMENT_CAPACITY) }) });
        }
        updates.push({ recordType, recordId: roomId, expected: state.rootBytes,
            next: asBytes({ version: 2, segmentCount: Math.ceil(all.length / REPLAY_SEGMENT_CAPACITY), entryCount: all.length } satisfies ReplayRoot) });
        return updates;
    }
    let root = parseReplayRoot(state.rootBytes);
    const lastPage = state.lastSegmentBytes ? parseReplaySegment(state.lastSegmentBytes, (_value): _value is T => true) : [];
    const lastRoom = state.segmentCount - 1;
    if (lastPage.length > 0 && lastPage.length + additions.length <= REPLAY_SEGMENT_CAPACITY) {
        updates.push({ recordType, recordId: replaySegmentId(roomId, lastRoom), expected: state.lastSegmentBytes,
            next: asBytes({ version: 1, entries: [...lastPage, ...additions] }) });
    } else {
        let remaining = [...additions];
        let segmentCount = state.segmentCount;
        if (lastPage.length > 0 && lastPage.length < REPLAY_SEGMENT_CAPACITY && remaining.length > 0) {
            const fill = remaining.splice(0, REPLAY_SEGMENT_CAPACITY - lastPage.length);
            updates.push({ recordType, recordId: replaySegmentId(roomId, lastRoom), expected: state.lastSegmentBytes,
                next: asBytes({ version: 1, entries: [...lastPage, ...fill] }) });
        }
        while (remaining.length) {
            const page = remaining.splice(0, REPLAY_SEGMENT_CAPACITY);
            updates.push({ recordType, recordId: replaySegmentId(roomId, segmentCount++), expected: undefined,
                next: asBytes({ version: 1, entries: page }) });
        }
        root = { version: 2, segmentCount, entryCount: all.length };
    }
    updates.push({ recordType, recordId: roomId, expected: state.rootBytes,
        next: asBytes({ version: 2, segmentCount: root!.segmentCount, entryCount: all.length } satisfies ReplayRoot) });
    return updates;
};

type RoomMessageSeenEvent = { id: string; commitment: string };
const parseRoomMessageSeen = (bytes: ArrayBuffer | undefined): RoomMessageSeenEvent[] => {
    if (!bytes) return [];
    const value: unknown = JSON.parse(decoder.decode(bytes));
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).sort().join(',') !== 'events,version' ||
        (value as { version?: unknown }).version !== 1 || !Array.isArray((value as { events?: unknown }).events) ||
        (value as { events: unknown[] }).events.some((item) => !item || typeof item !== 'object' || Array.isArray(item) ||
            Object.keys(item).sort().join(',') !== 'commitment,id' ||
            typeof (item as RoomMessageSeenEvent).id !== 'string' || !/^v1:[0-9a-f]{64}$/.test((item as RoomMessageSeenEvent).id) ||
            typeof (item as RoomMessageSeenEvent).commitment !== 'string' || !/^v1:[0-9a-f]{64}$/.test((item as RoomMessageSeenEvent).commitment))) {
        throw new Error('Modern room-message replay state is invalid.');
    }
    return (value as { events: RoomMessageSeenEvent[] }).events;
};

const firstMessage = (envelope: EncryptedEnvelope): string => {
    if (envelope.version !== VODOZEMAC_ENVELOPE_VERSION || envelope.strategy !== VODOZEMAC_STRATEGY_ID ||
        !envelope.data || typeof envelope.data !== 'object' || Array.isArray(envelope.data)) {
        throw new Error('Unsupported modern message.');
    }
    return validatedOlmMessage(envelope);
};

const unframeFirstMessage = (bytes: ArrayBuffer): Uint8Array => {
    const value = new Uint8Array(bytes);
    try {
        if (value.length < 2 || value[0] !== 1 || value[1] !== 1) throw new Error('Modern message binding is invalid.');
        return value.slice(2);
    } finally { value.fill(0); }
};

const canonicalJoinIntroduction = (event: Omit<JoinIntroduction, 'signature'>): Uint8Array => encoder.encode(JSON.stringify(event));

const encodeJoinIntroduction = (event: JoinIntroduction): ArrayBuffer => {
    const body = encoder.encode(JSON.stringify(event));
    const result = new Uint8Array(JOIN_INTRODUCTION_MAGIC.length + body.length);
    result.set(JOIN_INTRODUCTION_MAGIC);
    result.set(body, JOIN_INTRODUCTION_MAGIC.length);
    body.fill(0);
    return result.buffer;
};

const parseJoinIntroduction = (payload: Uint8Array): JoinIntroduction | undefined => {
    if (payload.length < JOIN_INTRODUCTION_MAGIC.length ||
        !JOIN_INTRODUCTION_MAGIC.every((byte, index) => payload[index] === byte)) return undefined;
    const bytes = payload.subarray(JOIN_INTRODUCTION_MAGIC.length);
    if (bytes.length > 2048) throw new Error('Join introduction is invalid.');
    let value: unknown;
    try { value = JSON.parse(strictMessageDecoder.decode(bytes)); }
    catch { throw new Error('Join introduction is invalid.'); }
    const expected = ['conversationId', 'createdAt', 'eventId', 'identityCommitment', 'senderAddress', 'signature', 'type', 'version'];
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).sort().join(',') !== expected.join(',') ) throw new Error('Join introduction is invalid.');
    const item = value as Record<string, unknown>;
    if (item.version !== 1 || item.type !== 'join-introduction' ||
        typeof item.eventId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(item.eventId) ||
        typeof item.conversationId !== 'string' || !/^[0-9a-f-]{36}$/i.test(item.conversationId) ||
        typeof item.senderAddress !== 'string' || !/^[0-9a-f-]{36}$/i.test(item.senderAddress) ||
        typeof item.identityCommitment !== 'string' || item.identityCommitment.length < 8 || item.identityCommitment.length > 128 ||
        !Number.isSafeInteger(item.createdAt) ||
        typeof item.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(item.signature)) {
        throw new Error('Join introduction is invalid.');
    }
    return item as JoinIntroduction;
};

const parseJoinIntroductionRecord = (bytes: ArrayBuffer | undefined): JoinIntroductionRecord | undefined => {
    if (!bytes) return undefined;
    let value: unknown;
    try { value = JSON.parse(decoder.decode(bytes)); } catch { throw new Error('Saved join introduction is invalid.'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Saved join introduction is invalid.');
    const item = value as Record<string, unknown>;
    if (Object.keys(item).some((key) => !['version', 'recipientAddress', 'recipientIdentityCommitment', 'envelope', 'clientId', 'senderOrigin', 'roomMessageVersion', 'invitationId', 'state', 'relayId', 'authenticatedCapabilities'].includes(key)) ||
        item.version !== 1 || typeof item.recipientAddress !== 'string' || !/^[0-9a-f-]{36}$/i.test(item.recipientAddress) ||
        typeof item.recipientIdentityCommitment !== 'string' || item.recipientIdentityCommitment.length < 8 || item.recipientIdentityCommitment.length > 128 ||
        (item.envelope !== undefined && firstMessage(item.envelope as EncryptedEnvelope) === undefined) ||
        (item.clientId !== undefined && (typeof item.clientId !== 'string' || !item.clientId)) ||
        (item.roomMessageVersion !== undefined && item.roomMessageVersion !== 1) ||
        (item.senderOrigin !== undefined && !isSenderOriginMetadata(item.senderOrigin)) ||
        (item.invitationId !== undefined && (typeof item.invitationId !== 'string' || !/^[0-9a-f-]{36}$/i.test(item.invitationId))) ||
        (item.state !== undefined && !['PENDING_LOCAL', 'PENDING_REMOTE', 'ESTABLISHED', 'FAILED_OR_UNSUPPORTED'].includes(String(item.state))) ||
        (item.relayId !== undefined && (typeof item.relayId !== 'string' || !item.relayId)) ||
        (item.authenticatedCapabilities !== undefined && (!Array.isArray(item.authenticatedCapabilities) || item.authenticatedCapabilities.length !== 2 || item.authenticatedCapabilities[0] !== 'join-introduction-v1' || item.authenticatedCapabilities[1] !== 'room-message-v1'))) {
        throw new Error('Saved join introduction is invalid.');
    }
    return item as JoinIntroductionRecord;
};

/** A verified repair request, with what is needed to honour it. */
type HonouredRequest = { verdict: { readonly nonce: string; readonly expiresAt: number }; contact: { readonly identityId: string; readonly verification: string; readonly changeStatus: string }; resend?: ReadonlyMap<string, ResendableMessage> };

/** An expired protected file can no longer be fetched, so its reference is not worth sending again. */
const fileReferenceExpired = (text: string, now: number): boolean => {
    if (!text.startsWith('k3ncrypt-file-')) return false;
    try { return parseFileReference(text).expiresAt <= now; } catch { return true; }
};

/** Application-facing modern path; it uses the same relay transport and ACK callback as legacy chat. */
export class ModernConversation {
    private readonly runtime: VodozemacRuntime;
    private readonly registry: ContactIdentityRegistry;
    private readonly modes: ConversationModeStore;
    private readonly subscriptions: SubscriptionType = new Map();
    private readonly transportManager: TransportManager;
    private roomTransport?: RoomTransportChannel;
    private deliveryCoordinator?: DeliveryCoordinator;
    private readonly deliveryMutex = new AsyncMutex();
    private readonly receiveMutex = new AsyncMutex();
    private roomId?: string;
    private capability?: string;
    private remoteAddress?: string;
    private remoteIdentityCommitment?: string;
    private joinIntroductionPending = false;
    /** Delivery may be emitted by the relay before submit() returns its id. */
    private readonly earlyJoinIntroductionDeliveries = new Set<string>();
    private lastInboundFailureCategory?: string;
    private lastConnectionFailureCategory?: string;
    private sessionHealth: 'healthy' | 'unhealthy' | 'renewal-pending' = 'healthy';
    private sessionHealthObserver?: (health: 'healthy' | 'unhealthy' | 'renewal-pending') => void;
    private inboundDiagnosticEvents: InboundDiagnosticEvent[] = [];
    /** A replay can arrive while connect() owns the conversation tab lock. */
    private connecting = false;
    private readonly inboundLockAbort = new AbortController();
    private localAddress?: string;
    private localIdentityId?: string;
    /** Pinned-key reads triggered by repair requests in the last hour (memory only; check LOW). */
    private repairKeyReads: number[] = [];
    /** Test builds only: the global hook this conversation installed, removed again on close. */
    private testOnlyRepairHook?: (options?: { mode?: TestOnlyRepairMode }) => Promise<boolean>;
    private readonly repairRequestMutex = new AsyncMutex();
    private repairPeerWait?: { cancel: () => void };
    private repairNoticeObserver?: (notice: SessionRepairNotice | undefined) => void;
    private resendSource?: ResendSource;
    /** After a failed attempt (relay away, no free key) the re-send set waits a little instead of asking every 5 s. */
    private resendBlockedUntil = 0;
    private testOnlyLastRepairRequest?: { canonicalUnsignedJson: string; signature: string };
    private userScope?: string;
    private localDeviceId?: string;
    private callComposition?: AuthenticatedCallComposition;
    private callSignalTransport?: AuthenticatedCallComposition['signalTransport'];
    /** Calls milestone 2: signals that arrived before the call receiver existed, replayed when it is installed. */
    private readonly pendingCallSignals = new PendingSignals<{ plaintext: ArrayBuffer } | { envelope: import('../core/contracts').EncryptedEnvelope }>();
    private deviceControlChannel?: AuthenticatedDeviceControlChannel;
    private deviceLifecycle?: DeviceLifecycleService;
    private deviceLifecyclePersistence?: SecureStorageDeviceLifecyclePersistence;
    private deviceTrust?: DeviceTrustEnforcer;
    private trustEvents?: TrustStateEventCoordinator;
    private trustEpoch?: number;
    private syncController?: RuntimeSyncController;
    private deliveryObserver?: (clientId: string, state: 'accepted' | 'stored' | 'rejected' | 'held') => void;
    private syncRelay?: SocketSyncRelay;
    private groupAdapter?: SecureStorageGroupRuntimeAdapter;
    private groupRuntime?: GroupSecurityRuntime;
    private recoveryRuntime?: RecoveryRuntime;
    private durableProofs?: DeviceProofClient;
    private signalProofs?: SignalProofReserve;
    private retryTimer?: ReturnType<typeof setInterval>;
    private onMessage?: (text: string, envelopeId: string) => InboundMessageAcceptancePlan | Promise<InboundMessageAcceptancePlan>;
    private onContactChange?: (contact: StoredContactIdentity) => void | Promise<void>;
    private onDeviceControl?: (message: DeviceControlEvent) => void;
    private readonly tabOwnerId = `${Math.random().toString(36).slice(2)}-${Date.now()}`;
    private fallbackLeaseKey?: string;
    private fallbackLeaseTimer?: ReturnType<typeof setInterval>;
    private unloadHandler?: () => void;

    constructor(private readonly storage: SecureStorage, loader: VodozemacBindingsLoader, transportManager?: TransportManager) {
        this.runtime = new VodozemacRuntime(storage, loader);
        this.registry = new ContactIdentityRegistry(storage);
        this.modes = new ConversationModeStore(storage);
        const inboundHandler = async (message: import('../core/contracts').InboundTransportEnvelope): Promise<boolean | import('../core/contracts').InboundTransportDecision> => {
            if (!this.roomId || message.conversationId !== this.roomId) throw new Error('Inbound relay event is not bound to this room.');
            if (message.channel === 'signaling') {
                testOnlyCallSignalStage('signal-received');
                try {
                    if (this.sessionHealth === 'unhealthy') throw new Error('signaling_session_unhealthy');
                    await this.assertCurrentDeviceTrust();
                    testOnlyCallSignalStage('trust-check-passed');
                    this.prepareDeviceControl();
                    if (this.deviceControlChannel) {
                        testOnlyCallSignalStage('signal-decrypt-started');
                        const plaintext = await this.runtime.decrypt('signaling', message.envelope);
                        testOnlyCallSignalStage('signal-decrypted');
                        const control = await this.deviceControlChannel.decode(plaintext);
                        if (control) await this.handleDeviceControl(control);
                        else if (this.callSignalTransport) {
                            await this.callSignalTransport.receivePlaintext(plaintext);
                            testOnlyCallSignalStage('call-signal-accepted');
                        } else { this.pendingCallSignals.hold({ plaintext }); testOnlyCallSignalStage('call-listener-unavailable-held'); }
                    } else if (this.callSignalTransport) {
                        testOnlyCallSignalStage('signal-decrypt-started');
                        await this.callSignalTransport.receive(message.envelope);
                        testOnlyCallSignalStage('signal-decrypted');
                        testOnlyCallSignalStage('call-signal-accepted');
                    } else { this.pendingCallSignals.hold({ envelope: message.envelope }); testOnlyCallSignalStage('call-listener-unavailable-held'); }
                } catch {
                    testOnlyCallSignalStage('signal-handler-rejected');
                    throw new Error('Authenticated signaling receive failed.');
                }
                return false;
            }
            return this.decideInbound(message.envelope, message.senderRoutingId, message.messageId);
        };
        const relay = transportManager ? undefined : new SocketIoRelayTransport(() => this.subscriptions, new Logger('ModernConversation'), inboundHandler);
        this.transportManager = transportManager ?? new DefaultTransportManager(relay!);
        if (transportManager?.setEnvelopeHandler) transportManager.setEnvelopeHandler(inboundHandler);
        this.subscriptions.set('on-alice-join', new Set([() => {
            void this.retryPending();
            void this.retryJoinIntroduction();
        }]));
        this.subscriptions.set('delivered', new Set([(id: string) => { void this.acceptDelivery(id); }]));
        this.subscriptions.set('not-accepted', new Set([(id: string) => { void this.rejectDelivery(id); }]));
        transportManager?.setDeliveryStatusHandler?.((eventId, status) => {
            const listeners = this.subscriptions.get(status === 'accepted' ? 'delivered' : 'not-accepted');
            listeners?.forEach((listener) => { try { listener(eventId); } catch { /* Delivery state is persisted by its owner. */ } });
        });
    }

    private get transport(): TransportManager {
        if (!this.roomTransport) throw new Error('Conversation room transport is not bound.');
        return this.roomTransport;
    }

    private get delivery(): DeliveryCoordinator {
        if (!this.deliveryCoordinator) throw new Error('Conversation room delivery is not bound.');
        return this.deliveryCoordinator;
    }

    public async connect(roomId: string, capability: string, remoteAddress?: string, remoteIdentityCommitment?: string, onMessage?: (text: string, envelopeId: string) => InboundMessageAcceptancePlan | Promise<InboundMessageAcceptancePlan>, onContactChange?: (contact: StoredContactIdentity) => void | Promise<void>, onDeviceControl?: (message: DeviceControlEvent) => void, options?: { sendJoinIntroduction?: boolean; invitation?: SignedModernInvitation; createInvitation?: boolean }): Promise<ModernConnectionDetails> {
        const details = await this.withTabLock(roomId, async () => {
            this.connecting = true;
            try {
                return await this.connectUnlocked(roomId, capability, remoteAddress, remoteIdentityCommitment, onMessage, onContactChange, onDeviceControl, options);
            }
            finally { this.connecting = false; }
        }, true);
        const activeTransport = this.transport.activeTransport();
        activeTransport?.onSessionRepairRequested?.((authenticatedRequest) => { if (sessionRepairRollout.honourRequests) void this.honourSessionRepairRequest(authenticatedRequest).catch(() => false); });
        if (this.sessionHealth !== 'unhealthy' && activeTransport && 'requestMailboxReplay' in activeTransport && typeof activeTransport.requestMailboxReplay === 'function') await activeTransport.requestMailboxReplay();
        // After the replay: a fresh session that was already waiting in the mailbox answers the request.
        void this.sendPendingRepairRequest();
        return details;
    }

    private async connectUnlocked(roomId: string, capability: string, remoteAddress?: string, remoteIdentityCommitment?: string, onMessage?: (text: string, envelopeId: string) => InboundMessageAcceptancePlan | Promise<InboundMessageAcceptancePlan>, onContactChange?: (contact: StoredContactIdentity) => void | Promise<void>, onDeviceControl?: (message: DeviceControlEvent) => void, options?: { sendJoinIntroduction?: boolean; invitation?: SignedModernInvitation; createInvitation?: boolean }): Promise<ModernConnectionDetails> {
        if (!/^[0-9a-f-]{36}$/i.test(roomId) || !capability) throw new Error('Invalid private conversation invitation.');
        if (this.roomId && this.roomId !== roomId) throw new Error('A ModernConversation cannot change its bound room.');
        this.roomId = roomId;
        this.roomTransport ??= new RoomTransportChannel(roomId, this.transportManager);
        this.deliveryCoordinator ??= new DeliveryCoordinator(new RelayPathAdapter(this.roomTransport));
        this.sessionHealth = 'healthy';
        this.lastConnectionFailureCategory = undefined;
        this.capability = capability;
        this.remoteIdentityCommitment = remoteIdentityCommitment;
        let introductionRecord = parseJoinIntroductionRecord(await this.storage.read(JOIN_INTRODUCTION_RECORD, roomId));
        if (options?.sendJoinIntroduction && remoteAddress && remoteIdentityCommitment) {
            if (introductionRecord && (introductionRecord.recipientAddress !== remoteAddress || introductionRecord.recipientIdentityCommitment !== remoteIdentityCommitment)) {
                throw new Error('Saved join introduction does not match this invitation.');
            }
            introductionRecord ??= { version: 1, recipientAddress: remoteAddress, recipientIdentityCommitment: remoteIdentityCommitment, state: options.invitation ? 'PENDING_LOCAL' : 'FAILED_OR_UNSUPPORTED', ...(options.invitation ? { invitationId: options.invitation.invitationId, authenticatedCapabilities: options.invitation.capabilities } : {}) };
            if (options.invitation && !introductionRecord.envelope && !introductionRecord.authenticatedCapabilities) {
                introductionRecord = { ...introductionRecord, invitationId: options.invitation.invitationId, authenticatedCapabilities: options.invitation.capabilities, state: 'PENDING_LOCAL' };
            }
            await this.storage.write(JOIN_INTRODUCTION_RECORD, roomId, asBytes(introductionRecord));
        }
        this.joinIntroductionPending = Boolean(introductionRecord && introductionRecord.state !== 'ESTABLISHED');
        this.onMessage = onMessage;
        this.onContactChange = onContactChange;
        this.onDeviceControl = onDeviceControl;
        await this.runtime.initialize();
        const own = await this.runtime.restoreOrCreateIdentity();
        this.localIdentityId = own.identityId;
        const publicationBytes = await this.storage.read(PUBLICATION_RECORD, 'local');
        const publication = publicationBytes ? JSON.parse(decoder.decode(publicationBytes)) as PublicationMarker : undefined;
        if (publication && (publication.version !== 1 || !publication.address || publication.roomId !== roomId)) {
            throw new Error('A previous key publication has an uncertain outcome. This identity cannot publish again automatically.');
        }
        let saved = await this.modes.read(roomId);
        const renewal = parseSessionRenewal(await this.storage.read(SESSION_RENEWAL_RECORD, roomId));
        if (renewal) this.sessionHealth = 'renewal-pending';
        if (!saved?.sessionId) await this.cleanupRetiredSession(roomId);
        if (saved?.sessionId && await this.auditAndMigratePersistedSession(roomId, saved.sessionId)) {
            saved = await this.modes.read(roomId);
        }
        const requestedContact = remoteAddress === saved?.localAddress ? undefined : remoteAddress;
        if (saved?.remoteAddress && requestedContact && saved.remoteAddress !== requestedContact) throw new Error('The contact address changed. Review the connection before continuing.');
        this.remoteAddress = requestedContact ?? saved?.remoteAddress;
        if (saved?.sessionId) {
            try { await this.runtime.restoreSession(roomId, saved.sessionId); }
            catch (error) {
                const category = error && typeof error === 'object' && 'restoreFailureCategory' in error
                    ? (error as { restoreFailureCategory?: unknown }).restoreFailureCategory : undefined;
                if (category !== 'session-record-missing') throw error;
                this.sessionHealth = 'unhealthy';
            }
        }
        let localAddress = saved?.localAddress ?? publication?.address;
        let routingProof = saved?.routingProof ?? publication?.routingProof;
        let localPublicationExpired = false;
        if (localAddress) {
            try { await fetchVodozemacBundle(roomId, capability, localAddress); }
            catch (error) {
                // An existing session's server-side key lookup failure is not
                // evidence that its invitation or local verified identity expired.
                // Preserve the error/status and keep restoration fail-closed.
                if (saved?.sessionId && (error as { status?: number })?.status === 404) localPublicationExpired = true;
                else if (saved?.sessionId) throw error;
                else throw new Error('This private invitation expired. Create a fresh conversation to continue.');
            }
            const localBundle = await this.runtime.getPublicBundle();
            if (!localPublicationExpired && localBundle.oneTimeKeys.length < 10) {
                try {
                    await this.runtime.replenishOneTimeKeys(20);
                    if (!saved?.routingProof) throw new Error('Pre-key ownership proof is unavailable.');
                    await renewVodozemacBundle(roomId, capability, localAddress, saved.routingProof, await this.runtime.getPublicBundle());
                    await this.runtime.markPublicKeysPublished();
                } catch {
                    // Renewal is availability work. Keep the existing identity/session usable and retry on a later open.
                }
            }
        }
        if (!localAddress) {
            const ownBundle = await this.runtime.getPublicBundle();
            if (ownBundle.oneTimeKeys.length === 0) await this.runtime.replenishOneTimeKeys();
            await this.storage.write(PUBLICATION_RECORD, 'local', asBytes({ version: 1, roomId }));
            const published = await publishVodozemacBundle(roomId, capability, await this.runtime.getPublicBundle());
            localAddress = published.address;
            routingProof = published.renewalProof;
            await this.storage.write(PUBLICATION_RECORD, 'local', asBytes({ version: 1, roomId, address: localAddress, routingProof: published.renewalProof }));
        }
        if (publication || !saved?.localAddress) {
            if (!routingProof) throw new Error('Modern routing ownership proof is unavailable.');
            await this.modes.write(roomId, { localAddress, remoteAddress: this.remoteAddress, sessionId: saved?.sessionId, routingProof });
            await this.runtime.markPublicKeysPublished();
            await this.storage.delete(PUBLICATION_RECORD, 'local');
        }
        const currentMode = await this.modes.read(roomId);
        routingProof = currentMode?.routingProof ?? routingProof;
        await this.modes.write(roomId, { localAddress, remoteAddress: this.remoteAddress, sessionId: saved?.sessionId, routingProof });
        this.localAddress = localAddress;
        await this.pruneSessionRepairNonces();

        this.deviceLifecyclePersistence = new SecureStorageDeviceLifecyclePersistence(this.storage);
        const binding = await ensureDeviceRegistered(this.storage, this.deviceLifecyclePersistence, this.localIdentityId,
            { signControlEvent: (payload) => this.runtime.signControlEvent(payload) }, async () => (await this.runtime.getPublicBundle()).identity.ed25519);
        this.userScope = binding.userScope;
        this.localDeviceId = binding.deviceId;
        const existingDeviceList = await this.deviceLifecyclePersistence.read(binding.userScope);
        if (!existingDeviceList) {
            const initialList = createDeviceList({ version: 1, identityReference: binding.userScope, epoch: 0, previousCommitment: null,
                devices: [createDeviceEntry({ deviceId: binding.deviceId, publicIdentityReference: this.localIdentityId, algorithm: 'Olm-Curve25519+Ed25519', state: 'active', createdAt: Date.now() })] });
            await this.deviceLifecyclePersistence.initialize(binding.userScope, initialList);
        }
        this.deviceTrust = new DeviceTrustEnforcer(this.deviceLifecyclePersistence, binding.userScope, binding.deviceId, this.localIdentityId);
        const trustSnapshot = await this.deviceTrust.snapshot();
        await this.deviceTrust.assertTrustedAt(trustSnapshot.list.epoch);
        this.configureFreshnessFrom(trustSnapshot);
        this.trustEpoch = trustSnapshot.list.epoch;
        this.trustEvents = new TrustStateEventCoordinator(this.deviceTrust, binding.userScope);
        this.prepareDeviceControl();
        this.syncController = new RuntimeSyncController(
            binding.userScope,
            binding.deviceId,
            this.deviceTrust,
            new SecureSyncPersistence(this.storage),
        );
        await this.syncController.recover();

        const activeTransport = this.transport.activeTransport();
        this.durableProofs = new DeviceProofClient(
            { signControlEvent: (payload) => this.runtime.signControlEvent(payload) },
            async () => {
                if (!this.userScope || !this.localDeviceId || !this.localIdentityId || this.trustEpoch === undefined) throw new Error('Device trust is unavailable.');
                return { accountIdentityReference: this.userScope, deviceId: this.localDeviceId, deviceIdentityReference: this.localIdentityId, epoch: this.trustEpoch };
            },
        );
        this.signalProofs = new SignalProofReserve(this.durableProofs);
        if (activeTransport && 'setDeviceProofProvider' in activeTransport && typeof activeTransport.setDeviceProofProvider === 'function') activeTransport.setDeviceProofProvider(this.signalProofs);
        if (localPublicationExpired) {
            await this.runtime.replenishOneTimeKeys(20);
            await replenishAuthenticatedPrekeys(roomId, capability, localAddress!, await this.routingRequestAuthority(), await this.runtime.getPublicBundle());
            await this.runtime.markPublicKeysPublished();
        }
        if (this.remoteAddress && saved?.sessionId) {
            let contactBundle;
            try { contactBundle = await this.fetchPinnedPeerBundle(this.remoteAddress); }
            catch (error) { this.lastConnectionFailureCategory = 'prekey-session-lookup-failure'; throw error; }
            try {
                if (options?.invitation) {
                    const pinned = await this.registry.get(this.remoteAddress, false);
                    // Invitation expiry gates first admission, not a previously accepted relationship.
                    // Require the encrypted local receipt, restored session and exact unchanged pin;
                    // still verify the signed invitation and require normal server/device admission.
                    const established = this.sessionHealth === 'healthy' && Boolean(this.runtime.activeSessionId) &&
                        introductionRecord?.state === 'ESTABLISHED' && introductionRecord.invitationId === options.invitation.invitationId &&
                        introductionRecord.recipientAddress === this.remoteAddress && introductionRecord.recipientIdentityCommitment === remoteIdentityCommitment &&
                        pinned?.contactId === this.remoteAddress && pinned.changeStatus === 'unchanged' &&
                        pinned.identityId === remoteIdentityCommitment && pinned.identityId === await fingerprintVodozemacIdentity(contactBundle.identity);
                    await this.verifyModernInvitation(options.invitation, contactBundle.identity, roomId, capability, this.remoteAddress!, remoteIdentityCommitment, established);
                }
                await this.observe(this.remoteAddress, contactBundle.identity, remoteIdentityCommitment, false, true); }
            catch (error) { this.lastConnectionFailureCategory = 'sender-identity-mismatch'; throw error; }
        }

        if (this.remoteAddress && !saved?.sessionId) {
            // Validate and pin the invitation identity during join, but defer
            // claiming a peer one-time key until this device actually sends.
            // Otherwise both peers can independently create outbound Olm
            // sessions before the first message, and the first inbound
            // pre-key message is incorrectly routed to an unrelated session.
            let contact;
            try { contact = validateVodozemacPublicBundle(await fetchVodozemacBundle(roomId, capability, this.remoteAddress)); }
            catch (error) { this.lastConnectionFailureCategory = 'prekey-session-lookup-failure'; throw error; }
            try { if (options?.invitation) await this.verifyModernInvitation(options.invitation, contact.identity, roomId, capability, this.remoteAddress!, remoteIdentityCommitment);
                await this.observe(this.remoteAddress, contact.identity, remoteIdentityCommitment, false, true); }
            catch (error) { this.lastConnectionFailureCategory = 'sender-identity-mismatch'; throw error; }
        }
        this.prepareDeviceControl();

        if (!routingProof) throw new Error('Modern routing ownership proof is unavailable.');
        this.transport.activeTransport()?.setProtocolFeatures?.(advertisedRelayFeatures([JOIN_INTRODUCTION_FEATURE, ROOM_MESSAGE_V1_FEATURE, ROOM_CALL_SIGNAL_V2_FEATURE], sessionRepairRollout.honourRequests));
        await this.roomTransport!.connect(localAddress, capability, routingProof);
        if (this.joinIntroductionPending) await this.sendJoinIntroductionUnlocked();
        if (trustSnapshot.list.devices.filter((entry) => entry.state === 'active').length > 1) {
            void this.requestTrustRefresh().catch(() => undefined);
        }
        this.retryTimer = setInterval(() => { void this.retryPending(); if (this.joinIntroductionPending) void this.retryJoinIntroduction(); }, 5000);
        const browserWindow = (globalThis as typeof globalThis & { window?: { addEventListener?: (event: string, handler: () => void) => void } }).window;
        if (browserWindow?.addEventListener) {
            this.unloadHandler = () => this.releaseFallbackLease();
            browserWindow.addEventListener('beforeunload', this.unloadHandler);
            browserWindow.addEventListener('pagehide', this.unloadHandler);
        }
        void this.retryPending();
        if (testDiagnosticsEnabled()) {
            // Test builds only (owner rows 2-6): the test page asks the opened chat to send a signed repair request.
            const hook = (options?: { mode?: TestOnlyRepairMode }) => this.testOnlyRequestSignedSessionRepair(options);
            this.testOnlyRepairHook = hook;
            (globalThis as typeof globalThis & { __k3ncryptRequestSignedSessionRepair?: (options?: { mode?: TestOnlyRepairMode }) => Promise<boolean> }).__k3ncryptRequestSignedSessionRepair = hook;
        }
        const details: ModernConnectionDetails = { ownFingerprint: own.identityId, ownAddress: localAddress,
            contact: this.remoteAddress ? await this.registry.get(this.remoteAddress) : undefined };
        if (options?.createInvitation) details.signedInvitation = await this.createSignedInvitation(roomId, capability, own.identityId, localAddress);
        return details;
    }

    private async createSignedInvitation(roomId: string, capability: string, identityCommitment: string, inviterAddress: string): Promise<SignedModernInvitation> {
        const now = Date.now();
        const unsigned: UnsignedModernInvitation = { version: 2, type: 'k3ncrypt-first-contact-invitation', invitationId: crypto.randomUUID(), roomId, controlCapability: capability, inviterAddress, identityCommitment,
            capabilities: ['join-introduction-v1', 'room-message-v1'], createdAt: now, expiresAt: now + 24 * 60 * 60 * 1000 };
        return { ...unsigned, signature: canonicalSignatureEncoding(await this.runtime.signControlEvent(canonicalInvitation(unsigned))) };
    }

    private async routingRequestAuthority(): Promise<RoutingRequestAuthority> {
        if (!this.roomId || !this.localAddress || !this.durableProofs || !this.deviceTrust || this.trustEpoch === undefined) throw new Error('Authenticated routing recovery unavailable.');
        await this.deviceTrust.assertTrustedAt(this.trustEpoch);
        const mode = await this.modes.read(this.roomId);
        if (!mode?.routingProof || mode.localAddress !== this.localAddress) throw new Error('Saved routing ownership is unavailable.');
        return { participant: this.localAddress, routingProof: mode.routingProof, carrier: await this.durableProofs.acquire('device-control', { conversationId: this.roomId }) };
    }

    /** An established session can compare durable public identity without fetching disposable bootstrap keys. */
    private async fetchPinnedPeerBundle(address: string): Promise<ReturnType<typeof validateVodozemacPublicBundle>> {
        if (!this.roomId || !this.capability) throw new Error('Conversation is unavailable.');
        try { return validateVodozemacPublicBundle(await fetchVodozemacBundle(this.roomId, this.capability, address)); }
        catch (error) {
            if ((error as { status?: number })?.status !== 404 || !this.runtime.activeSessionId || this.sessionHealth !== 'healthy' || address !== this.remoteAddress) throw error;
            const pin = await this.registry.get(address, false);
            if (!pin || pin.changeStatus !== 'unchanged') throw error;
            const owner = this.localIdentityId, room = this.roomId;
            const identity = await fetchAuthenticatedRoutingIdentity(room, this.capability, address, await this.routingRequestAuthority());
            if (room !== this.roomId || owner !== this.localIdentityId || !this.runtime.activeSessionId || address !== this.remoteAddress || await fingerprintVodozemacIdentity(identity) !== pin.identityId) {
                throw new Error('The pinned contact or vault session changed.');
            }
            return validateVodozemacPublicBundle({ version: 1, protocol: 'vodozemac-olm-v1', identity, oneTimeKeys: [] });
        }
    }

    private async verifyModernInvitation(invitation: SignedModernInvitation, identity: VodozemacPublicIdentity, roomId: string, capability: string, address: string, commitment?: string, established = false): Promise<void> {
        const now = Date.now();
        const failClosed = async (): Promise<never> => {
            const bytes = await this.storage.read(JOIN_INTRODUCTION_RECORD, roomId);
            const record = parseJoinIntroductionRecord(bytes);
            if (record && !record.envelope && record.state !== 'FAILED_OR_UNSUPPORTED') await this.storage.write(JOIN_INTRODUCTION_RECORD, roomId, asBytes({ ...record, state: 'FAILED_OR_UNSUPPORTED' }));
            throw new Error('The signed invitation is expired, mismatched, or does not support safe first-contact bootstrap.');
        };
        if (invitation.version !== 2 || invitation.type !== 'k3ncrypt-first-contact-invitation' || invitation.roomId !== roomId || invitation.controlCapability !== capability ||
            invitation.inviterAddress !== address || invitation.identityCommitment !== commitment || invitation.capabilities.length !== 2 ||
            invitation.capabilities[0] !== 'join-introduction-v1' || invitation.capabilities[1] !== 'room-message-v1' || invitation.createdAt > now + 30_000 ||
            (!established && invitation.expiresAt <= now) || invitation.expiresAt <= invitation.createdAt || invitation.expiresAt - invitation.createdAt > 24 * 60 * 60 * 1000) return failClosed();
        if (await fingerprintVodozemacIdentity(identity) !== invitation.identityCommitment || !await this.verifyModernInvitationSignature(invitation, identity.ed25519)) return failClosed();
    }

    private async verifyModernInvitationSignature(invitation: SignedModernInvitation, publicKey: string): Promise<boolean> {
        try {
            const { signature, ...unsigned } = invitation;
            const key = await globalThis.crypto.subtle.importKey('raw', fromBase64Url(publicKey).slice().buffer as ArrayBuffer, { name: 'Ed25519' }, false, ['verify']);
            const signatureBytes = fromBase64Url(signature);
            return await globalThis.crypto.subtle.verify('Ed25519', key, signatureBytes.slice().buffer as ArrayBuffer, canonicalInvitation(unsigned).slice().buffer as ArrayBuffer);
        } catch { return false; }
    }

    public async getDeviceLifecycleState(): Promise<LifecycleStateSnapshot | undefined> {
        if (!this.deviceLifecyclePersistence || !this.userScope) return undefined;
        return this.deviceLifecyclePersistence.read(this.userScope);
    }

    public async getDeviceTrust(): Promise<DeviceTrustDecision> {
        if (!this.deviceTrust) return 'unavailable';
        return this.deviceTrust.decision();
    }

    public async getBootstrapState(): Promise<JoinIntroductionRecord['state']> {
        if (!this.roomId) return undefined;
        return parseJoinIntroductionRecord(await this.storage.read(JOIN_INTRODUCTION_RECORD, this.roomId))?.state;
    }

    /** Guarded test harness view containing only approved message lifecycle metadata. */
    public async testOnlyCryptoSnapshot(): Promise<{ conversationId?: string; roomTransportId?: string; sessionEstablished: boolean; bootstrapState?: JoinIntroductionRecord['state']; inboundEvents: InboundDiagnosticEvent[]; inboundFailureCategory?: string; connectionFailureCategory?: string }> {
        if (!testDiagnosticsEnabled()) throw new Error('Test-only diagnostics are disabled.');
        return { conversationId: this.roomId, roomTransportId: this.roomTransport?.roomId, sessionEstablished: this.hasEstablishedSession(), bootstrapState: await this.getBootstrapState(), inboundEvents: [...this.inboundDiagnosticEvents], inboundFailureCategory: this.lastInboundFailureCategory, connectionFailureCategory: this.lastConnectionFailureCategory };
    }

    public async testOnlyRelayRegistration(): Promise<{ connected: boolean; joinAcknowledged: boolean; channelHash?: string }> {
        if (!testDiagnosticsEnabled()) throw new Error('Test-only diagnostics are disabled.');
        const transport = this.transport.activeTransport();
        if (!(transport instanceof SocketIoRelayTransport)) return { connected: false, joinAcknowledged: false };
        return await transport.testOnlyRelayRegistration();
    }

    public testOnlyTransportKind(): 'multiplexed' | 'legacy' {
        if (!testDiagnosticsEnabled()) throw new Error('Test-only diagnostics are disabled.');
        return this.transport.activeTransport()?.requiresRoomMessageV1 ? 'multiplexed' : 'legacy';
    }

    public testOnlyPeerSupportsRoomMessageV1(): boolean {
        if (!testDiagnosticsEnabled()) throw new Error('Test-only diagnostics are disabled.');
        return this.transport.activeTransport()?.peerSupportsFeature?.('room-message-v1') === true;
    }

    private async testOnlyRecordInboundStage(stage: InboundDiagnosticStage, senderFingerprint?: string, failureCategory?: string): Promise<void> {
        if (!testDiagnosticsEnabled() || !this.roomId) return;
        try {
            const fingerprintHash = async (value?: string): Promise<string | undefined> => {
                if (!value || !globalThis.crypto?.subtle) return undefined;
                const digest = await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(value));
                return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
            };
            this.inboundDiagnosticEvents.push({
                conversationId: this.roomId,
                stage,
                receiverFingerprintHash: await fingerprintHash(this.localIdentityId),
                senderFingerprintHash: await fingerprintHash(senderFingerprint),
                ...(failureCategory ? { failureCategory } : {}),
            });
            if (this.inboundDiagnosticEvents.length > 100) this.inboundDiagnosticEvents.splice(0, this.inboundDiagnosticEvents.length - 100);
        } catch {
            // Test diagnostics must never affect message acceptance.
        }
    }

    /** Short-lived request proof for the host's authenticated ciphertext attachment adapter. */
    public async attachmentAuthorizationHeaders(operation: import('../devices/deviceProofClient').DeviceProofOperation = 'attachment:read'): Promise<Record<string, string>> {
        await this.assertCurrentDeviceTrust();
        if (!this.roomId || !this.capability || !this.localAddress) throw new Error('Attachment authorization is unavailable.');
        const mode = await this.modes.read(this.roomId);
        if (!mode?.routingProof || mode.localAddress !== this.localAddress) throw new Error('Attachment ownership proof is unavailable.');
        if (!this.durableProofs) throw new Error('Attachment device proof unavailable.');
        const proof = await this.durableProofs.acquire(operation, { conversationId: this.roomId });
        return {
            'X-K3ncrypt-Device-Proof': toBase64Url(encoder.encode(JSON.stringify(proof.deviceAuthorizationProof))),
            'X-K3ncrypt-Device-Nonce': proof.proofNonce,
            'X-K3ncrypt-Conversation': this.roomId,
            'X-K3ncrypt-Participant': this.localAddress,
            'X-K3ncrypt-Control-Capability': this.capability,
            'X-K3ncrypt-Routing-Proof': mode.routingProof,
            'X-K3ncrypt-Request-Id': crypto.randomUUID(),
        };
    }

    /** File authority uses the same protected canonical contact record as explicit verification. */
    /**
     * refreshFromServer=false (M3a) re-checks only the local contact record: used for per-chunk
     * checks inside a transfer whose start already fetched and observed the server bundle.
     */
    public async fileTransferBinding(requireVerified: boolean, refreshFromServer = true): Promise<import('../files/protocol').FileBinding> {
        await this.assertCurrentDeviceTrust();
        if (!this.roomId || !this.capability || !this.localAddress || !this.localIdentityId || !this.remoteAddress) throw new Error('File contact unavailable.');
        if (refreshFromServer) {
            const bundle = await this.fetchPinnedPeerBundle(this.remoteAddress);
            await this.observe(this.remoteAddress, bundle.identity, this.remoteIdentityCommitment);
        }
        const contact = await this.registry.get(this.remoteAddress);
        if (!contact) throw Object.assign(new Error('Verified unchanged contact required.'), { safeDiagnosticCode: 'RECIPIENT_AUTHORITY_MISSING' });
        if (contact.changeStatus !== 'unchanged') throw Object.assign(new Error('Verified unchanged contact required.'), { safeDiagnosticCode: 'RECIPIENT_AUTHORITY_CHANGED' });
        if (requireVerified && contact.verification !== 'verified') throw Object.assign(new Error('Verified unchanged contact required.'), { safeDiagnosticCode: 'VERIFICATION_REQUIRED' });
        return { conversationId: this.roomId, senderParticipantId: this.localAddress, recipientParticipantId: this.remoteAddress, senderIdentityReference: this.localIdentityId, recipientIdentityReference: contact.identityId };
    }

    /** Configures the all-member freshness fence used by every protected operation. */
    public configureDeviceTrustFreshness(activeMemberDeviceIds: readonly string[]): void {
        if (!this.deviceTrust || activeMemberDeviceIds.length === 0) throw new Error('Device trust is unavailable.');
        this.deviceTrust.configureFreshnessMembers(activeMemberDeviceIds);
    }

    public async requestTrustRefresh(): Promise<void> {
        this.prepareDeviceControl();
        if (!this.deviceControlChannel || !this.userScope || !this.localDeviceId) throw new Error('Device trust refresh is unavailable.');
        await this.deviceControlChannel.send({ type: 'trust-state-request', payload: { version: 1, scope: this.userScope, requesterDeviceId: this.localDeviceId, requestedAt: Date.now() } });
    }

    public async requestDeviceEnrollment(input: { requestedDeviceId: string; requestedPublicIdentityReference: string; algorithm: string }): Promise<EnrollmentRequest> {
        this.prepareDeviceControl();
        if (!this.deviceControlChannel || !this.localIdentityId || !this.remoteAddress) throw new Error('Device enrollment requires a ready modern session.');
        await this.assertCurrentDeviceTrust();
        const state = await this.getDeviceLifecycleState();
        if (!state) throw new Error('Device lifecycle state unavailable.');
        const contact = await this.registry.get(this.remoteAddress);
        if (!contact || contact.verification !== 'verified' || contact.changeStatus !== 'unchanged' || contact.identityId !== input.requestedPublicIdentityReference) throw new Error('Enrollment target identity is not authenticated.');
        const request = createEnrollmentRequest({ ...input, userScope: this.userScope!, knownEpoch: state.list.epoch });
        const service = this.requireDeviceLifecycle();
        const authorization = await service.approveEnrollment(request, this.deviceContext(), { deviceId: input.requestedDeviceId, publicIdentityReference: input.requestedPublicIdentityReference });
        await this.submitDurableEnrollment(authorization, input.requestedDeviceId, input.requestedPublicIdentityReference);
        const approvedState = await service.applyEnrollment(authorization, this.deviceContext());
        await this.deviceControlChannel.send({ type: 'enrollment-approval', payload: { version: 1, authorization, approvedState } satisfies EnrollmentApprovalPacket });
        return request;
    }

    public async approveDeviceEnrollment(request: EnrollmentRequest, confirmedTarget: { deviceId: string; publicIdentityReference: string }): Promise<DeviceAuthorization> {
        await this.assertCurrentDeviceTrust();
        const service = this.requireDeviceLifecycle();
        const authorization = await service.approveEnrollment(request, this.deviceContext(), confirmedTarget);
        await this.submitDurableEnrollment(authorization, confirmedTarget.deviceId, confirmedTarget.publicIdentityReference);
        const approvedState = await service.applyEnrollment(authorization, this.deviceContext());
        await this.deviceControlChannel!.send({ type: 'enrollment-approval', payload: { version: 1, authorization, approvedState } satisfies EnrollmentApprovalPacket });
        return authorization;
    }

    public async confirmDeviceEnrollment(packet: EnrollmentApprovalPacket): Promise<LifecycleStateSnapshot> {
        if (!this.deviceLifecyclePersistence || !this.localIdentityId || !this.localDeviceId || !this.roomId) throw new Error('Device enrollment requires a ready target device.');
        const authorization = packet.authorization;
        if (authorization.targetDeviceId !== this.localDeviceId || authorization.targetPublicIdentityReference !== this.localIdentityId) throw new Error('Enrollment target mismatch.');
        const targetContext = new DeviceContextAuthority(this.runtime.getAuthenticatedSession(), this.roomId,
            { deviceId: this.localDeviceId, identityReference: this.localIdentityId, userScope: authorization.userScope, verified: true }).localContext();
        const targetLifecycle = new DeviceLifecycleService(this.deviceLifecyclePersistence, { verify: async () => { throw new Error('Target device cannot issue enrollment approval.'); } });
        const joined = await new AuthenticatedDeviceJoinService(targetLifecycle, this.storage, this.deviceLifecyclePersistence).confirmApproval(packet, targetContext);
        this.userScope = joined.binding.userScope;
        this.localDeviceId = joined.binding.deviceId;
        this.deviceLifecycle = targetLifecycle;
        this.deviceTrust = new DeviceTrustEnforcer(this.deviceLifecyclePersistence, this.userScope, this.localDeviceId, this.localIdentityId);
        this.trustEvents = new TrustStateEventCoordinator(this.deviceTrust, this.userScope);
        this.configureFreshnessFrom(joined.state);
        const author = joined.state.list.devices.find((entry) => entry.deviceId === authorization.authorDeviceId);
        if (!author || author.state !== 'active') throw new Error('Enrollment issuer unavailable.');
        await this.deviceTrust.recordFreshnessEvidence({ version: 1, deviceId: author.deviceId, identityReference: author.publicIdentityReference, epoch: joined.state.list.epoch, commitment: joined.state.commitment, evidenceId: `enrollment:${joined.confirmation.confirmationDigest}` });
        this.trustEpoch = joined.state.list.epoch;
        await this.activateDurableEnrollment();
        await this.deviceControlChannel!.send({ type: 'enrollment-confirmation', payload: { authorization, confirmation: joined.confirmation } });
        return joined.state;
    }

    /** Target-side account joining: confirmation also installs the public lifecycle state and account namespace. */
    public async confirmDeviceEnrollmentAsAccountMember(authorization: DeviceAuthorization, targetStorage: SecureStorage, targetPersistence: import('../devices/lifecycle').DeviceLifecyclePersistence): Promise<LifecycleStateSnapshot> {
        await this.assertCurrentDeviceTrust();
        if (!this.deviceLifecycle || !this.userScope) throw new Error('Device lifecycle requires a ready modern session.');
        const joined = await new AuthenticatedDeviceJoinService(this.deviceLifecycle, targetStorage, targetPersistence).confirm(authorization, this.deviceContext());
        return joined.state;
    }

    public async rejectDeviceEnrollment(request: EnrollmentRequest): Promise<void> {
        if (!this.deviceControlChannel) throw new Error('Device enrollment requires a ready modern session.');
        await this.assertCurrentDeviceTrust();
        await this.deviceControlChannel.send({ type: 'enrollment-rejection', payload: { version: 1, transactionNonce: request.transactionNonce, expiresAt: request.expiresAt } });
    }

    public async revokeDevice(deviceId: string): Promise<DeviceAuthorization> {
        await this.assertCurrentDeviceTrust();
        const service = this.requireDeviceLifecycle();
        const authorization = await service.approveRevocation(deviceId, this.deviceContext());
        await this.deviceControlChannel!.send({ type: 'revocation', payload: authorization });
        const confirmation = await createRevocationConfirmation({ version: 1, authorizationDigest: authorization.authorizationDigest,
            targetDeviceId: authorization.targetDeviceId, confirmationNonce: `${authorization.transactionNonce}-confirm`, confirmedAt: Date.now(), expiresAt: authorization.expiresAt });
        const next = await service.applyRevocation(authorization, this.deviceContext(), confirmation);
        await this.deviceControlChannel!.send({ type: 'trust-state-snapshot', payload: { version: 1, state: next } });
        const target = next.list.devices.find((entry) => entry.deviceId === authorization.targetDeviceId);
        if (target && (target.state === 'active' || target.state === 'revoked')) {
            await this.deviceControlChannel!.send({ type: 'trust-state', payload: {
                version: 1, eventId: `${authorization.transactionNonce}:${next.list.epoch}`, scope: this.userScope!,
                epoch: next.list.epoch, commitment: next.commitment, deviceId: target.deviceId,
                identityReference: target.publicIdentityReference, state: target.state, createdAt: Date.now(),
            } satisfies TrustStateEvent });
        }
        this.configureFreshnessFrom(next);
        return authorization;
    }

    public async send(text: string): Promise<'pending'> {
        await this.sendWithReceipt(text);
        return 'pending';
    }

    public async sendWithReceipt(
        text: string,
        prepareHistoryUpdate?: (clientId: string) => Promise<SecureRecordUpdate>,
        supersedeHeldClientId?: string,
    ): Promise<string> {
        if (this.roomId) {
            const clientId = await this.withTabLock(this.roomId, () => this.sendUnlocked(text, prepareHistoryUpdate, supersedeHeldClientId));
            // Durable encrypted enqueue is the acceptance boundary. Relay I/O
            // must not retain the room lock and block another conversation
            // instance from restoring the same room.
            try { await this.retryPending(); } catch { /* Reconnect retries the committed ciphertext. */ }
            return clientId;
        }
        throw new Error('The private contact is not ready.');
    }

    public onDeliveryUpdate(observer: (clientId: string, state: 'accepted' | 'stored' | 'rejected' | 'held') => void): void { this.deliveryObserver = observer; }

    /** Observe the existing relay presence event to release active media when a peer leaves. */
    public onPeerDisconnect(observer: () => void): () => void {
        const listeners = this.subscriptions.get('on-alice-disconnect') ?? new Set<Function>();
        listeners.add(observer);
        this.subscriptions.set('on-alice-disconnect', listeners);
        return () => {
            listeners.delete(observer);
            if (listeners.size === 0) this.subscriptions.delete('on-alice-disconnect');
        };
    }

    private async sendUnlocked(text: string, prepareHistoryUpdate?: (clientId: string) => Promise<SecureRecordUpdate>, supersedeHeldClientId?: string): Promise<string> {
        if (this.sessionHealth === 'unhealthy') throw new Error('The encrypted session needs verified renewal before sending.');
        if (!this.roomId || !text.trim()) throw new Error('The private contact is not ready.');
        if (encoder.encode(text).byteLength > MAX_USER_MESSAGE_UTF8_BYTES) throw new Error(`Messages can be up to ${MAX_USER_MESSAGE_UTF8_BYTES.toLocaleString()} UTF-8 bytes.`);
        testOnlyDeliveryStage('send-start');
        await this.assertCurrentDeviceTrust();
        const contact = await this.getContact();
        if (contact?.changeStatus !== 'unchanged') throw numberChanged('Review this contact’s changed identity before sending.');
        if (this.transport.activeTransport()?.requiresRoomMessageV1 && (!contact || contact.verification !== 'verified' || !contact.identityId)) {
            throw checkRequired('Verify this contact again before using multiplexed delivery.');
        }
        const rawPayload = encoder.encode(text);
        if (startsWithBytes(rawPayload, JOIN_INTRODUCTION_MAGIC) ||
            (!this.transport.activeTransport()?.peerSupportsFeature?.(ROOM_MESSAGE_V1_FEATURE) && text.startsWith(`${ROOM_MESSAGE_V1_DOMAIN}\0`))) {
            throw new Error('This message begins with a reserved protocol marker and cannot be sent as plain text.');
        }
        let fileReference;
        try { fileReference = text.startsWith('k3ncrypt-file-') ? parseFileReference(text) : undefined; }
        catch { throw new Error('This text uses the reserved protected-file marker but is not a valid file reference.'); }
        if (fileReference && (!sameBinding(await this.fileTransferBinding(true), fileReference.context) || fileReference.expiresAt <= Date.now())) throw new Error('File identity binding rejected.');
        const sessionSetup = await this.prepareOutboundSession();
        const clientId = testOnlyNextMessageEventId() ?? crypto.randomUUID();
        testOnlyMessageFlow(clientId, this.roomId, 'crypto-session-ready', { state: this.runtime.activeSessionId ? 'existing-session' : sessionSetup ? 'first-outbound-session-prepared' : 'no-session' });
        await this.deliveryMutex.runExclusive(async () => {
            const encoded = await this.encodeOutboundMessage(text, clientId, fileReference ? 'attachment-reference' : 'text');
            const { plaintext, roomMessageVersion } = encoded;
            if (roomMessageVersion) testOnlyMessageFlow(clientId, this.roomId!, 'room-message-v1-created', { state: 'authenticated-room-envelope' });
            try {
                await this.runtime.encryptAndCommitOutbound('message', plaintext.buffer.slice(plaintext.byteOffset, plaintext.byteOffset + plaintext.byteLength) as ArrayBuffer,
                    async (envelope, sessionId) => {
                        testOnlyDeliveryStage('envelope-created');
                        const outboxBytes = await this.storage.read(OUTBOX_RECORD, this.roomId!);
                        const pending = parseList<PendingEnvelope>(outboxBytes);
                        if (pending.some((item) => item.clientId === clientId)) throw new Error('The sender message identifier already exists.');
                        if (supersedeHeldClientId) {
                            const held = pending.find((item) => item.clientId === supersedeHeldClientId && item.heldNotSentSecurely === true);
                            if (!held || !roomMessageVersion || fileReference) throw new Error('Held message cannot be safely retried in the current room.');
                        }
                        const nextPending = pending.filter((item) => item.clientId !== supersedeHeldClientId);
                        if (nextPending.length >= MAX_PENDING) throw new Error('Too many messages are waiting to send.');
                        nextPending.push({ envelope, clientId, senderOrigin: SENDER_ORIGIN, ...(roomMessageVersion ? { roomMessageVersion } : {}), recipientIdentityReference: contact.identityId, ...(fileReference ? { requiresVerifiedContact: true as const } : {}) });
                        const updates: SecureRecordUpdate[] = [
                            { recordType: OUTBOX_RECORD, recordId: this.roomId!, expected: outboxBytes, next: asBytes(nextPending) },
                        ];
                        const floorGuard = await prepareRoomMessageVersionFloorGuard(this.storage, this.roomId!, contact.identityId);
                        if (floorGuard.floor >= 1 && roomMessageVersion === undefined) {
                            throw new Error('This contact requires room-message-v1; retry to create a new secure message.');
                        }
                        updates.push(floorGuard.update);
                        if (sessionSetup) {
                            updates.push(await this.modes.prepareWrite(this.roomId!, { sessionId, remoteAddress: this.remoteAddress }));
                            const auditBytes = await this.storage.read(SESSION_AUDIT_RECORD, this.roomId!);
                            updates.push({ recordType: SESSION_AUDIT_RECORD, recordId: this.roomId!, expected: auditBytes,
                                next: asBytes({ version: 1, classification: 'active-established', direction: 'outbound', origin: 'first-message' } satisfies SessionAudit) });
                        }
                        if (this.sessionHealth === 'renewal-pending') {
                            const renewalBytes = await this.storage.read(SESSION_RENEWAL_RECORD, this.roomId!);
                            const renewal = parseSessionRenewal(renewalBytes);
                            if (!renewal) throw new Error('Verified renewal state is unavailable.');
                            updates.push({ recordType: SESSION_RENEWAL_RECORD, recordId: this.roomId!, expected: renewalBytes,
                                next: asBytes({ ...renewal, clientId } satisfies SessionRenewal) });
                        }
                        if (fileReference) updates.push(...await this.registry.prepareVerifiedFileGuards(this.remoteAddress!, fileReference.context.recipientIdentityReference));
                        if (prepareHistoryUpdate) updates.push(await prepareHistoryUpdate(clientId));
                        return updates;
                    }, sessionSetup ? { conversationId: this.roomId!, ...sessionSetup } : undefined);
                testOnlyMessageFlow(clientId, this.roomId!, 'sender-atomic-outbox-committed', { state: 'durable' });
            } finally { plaintext.fill(0); }
        });
        if (sessionSetup) this.lastConnectionFailureCategory = undefined;
        return clientId;
    }

    private async encodeOutboundMessage(text: string, eventId: string, kind: RoomMessageKind): Promise<{ plaintext: Uint8Array; roomMessageVersion?: 1 }> {
        const transport = this.transport.activeTransport();
        const peerSupportsV1 = Boolean(transport?.peerSupportsFeature?.(ROOM_MESSAGE_V1_FEATURE));
        const contact = await this.getContact();
        const latchedFloor = this.roomId && contact?.identityId
            ? await readRoomMessageVersionFloor(this.storage, this.roomId, contact.identityId) : 0;
        if (latchedFloor > 1) throw new Error('This contact requires a newer secure message format.');
        if (transport?.requiresRoomMessageV1 && !peerSupportsV1 && latchedFloor < 1) throw new Error('The multiplexed transport requires peer room-message-v1 support.');
        if (!peerSupportsV1 && !transport?.requiresRoomMessageV1 && latchedFloor < 1) return { plaintext: encoder.encode(text) };
        if (!this.roomId || !this.localIdentityId || !contact?.identityId || contact.changeStatus !== 'unchanged') {
            throw new Error('Stable identities are required for room-bound message delivery.');
        }
        return { plaintext: encodeRoomMessageV1({
            roomId: this.roomId,
            senderIdentityReference: this.localIdentityId,
            recipientIdentityReference: contact.identityId,
            eventId,
            kind,
            payload: encoder.encode(text),
        }), roomMessageVersion: 1 };
    }

    /** Fetches and verifies first-send material without advancing or persisting the local account. */
    private async prepareOutboundSession(): Promise<Omit<OutboundSessionInitialization, 'conversationId'> | undefined> {
        if (this.sessionHealth === 'unhealthy') throw new Error('The encrypted session needs verified renewal before sending.');
        if (this.runtime.activeSessionId) return undefined;
        if (!this.roomId || !this.capability || !this.remoteAddress) throw new Error('The private contact is not ready.');
        let contact;
        try { contact = validateVodozemacPublicBundle(await fetchVodozemacBundle(this.roomId, this.capability, this.remoteAddress)); }
        catch (error) { this.lastConnectionFailureCategory = 'prekey-session-lookup-failure'; throw error; }
        try { await this.observe(this.remoteAddress, contact.identity, this.remoteIdentityCommitment); }
        catch (error) { this.lastConnectionFailureCategory = 'sender-identity-mismatch'; throw error; }
        return this.claimOutboundKeys(contact);
    }

    private async claimOutboundKeys(contact: ReturnType<typeof validateVodozemacPublicBundle>): Promise<Omit<OutboundSessionInitialization, 'conversationId'>> {
        if (!this.roomId || !this.capability || !this.remoteAddress) throw new Error('The private contact is not ready.');
        if (contact.oneTimeKeys.length === 0) {
            this.lastConnectionFailureCategory = 'prekey-session-lookup-failure';
            throw new Error('The contact has no available invitation keys.');
        }
        let claimed;
        try { claimed = await claimVodozemacOneTimeKey(this.roomId, this.capability, this.remoteAddress, contact.oneTimeKeys[0].id); }
        catch (error) { this.lastConnectionFailureCategory = 'prekey-session-lookup-failure'; throw error; }
        if (claimed.key !== contact.oneTimeKeys[0].key) {
            this.lastConnectionFailureCategory = 'prekey-session-lookup-failure';
            throw new Error('The claimed invitation key changed.');
        }
        return { recipientIdentityKey: contact.identity.curve25519, recipientOneTimeKey: claimed.key };
    }

    private async retryJoinIntroduction(): Promise<void> {
        if (!this.roomId || !this.joinIntroductionPending) return;
        try {
            await this.withTabLock(this.roomId, () => this.sendJoinIntroductionUnlocked());
        } catch {
            // The persisted encrypted introduction is retried after the next
            // authenticated peer-presence event or conversation restore.
        }
    }

    private async sendJoinIntroductionUnlocked(): Promise<void> {
        if (!this.joinIntroductionPending || !this.roomId || !this.remoteAddress || !this.capability) return;
        const transport = this.transport.activeTransport();
        if (!transport) return;

        let record = parseJoinIntroductionRecord(await this.storage.read(JOIN_INTRODUCTION_RECORD, this.roomId));
        if (!record || record.recipientAddress !== this.remoteAddress || record.recipientIdentityCommitment !== this.remoteIdentityCommitment) return;
        // Only an inviter-signed V2 capability statement authorizes the first
        // encrypted introduction. Relay feature advertisements are hints only.
        if (!record.authenticatedCapabilities || !record.authenticatedCapabilities.includes('join-introduction-v1') || !record.authenticatedCapabilities.includes('room-message-v1')) {
            if (record.state !== 'FAILED_OR_UNSUPPORTED') await this.storage.write(JOIN_INTRODUCTION_RECORD, this.roomId, asBytes({ ...record, state: 'FAILED_OR_UNSUPPORTED' }));
            return;
        }
        const contact = await this.getContact();
        const floor = this.roomId && contact?.identityId ? await readRoomMessageVersionFloor(this.storage, this.roomId, contact.identityId) : 0;
        if (floor > 1) throw new Error('This contact requires a newer secure message format.');
        if (floor >= 1 && record.envelope && record.roomMessageVersion !== 1) return;
        if (transport.requiresRoomMessageV1 && record.envelope && record.roomMessageVersion !== 1) {
            throw new Error('A legacy join introduction cannot be sent over a room-message-v1-required transport.');
        }
        if (!record.envelope) {
            await this.assertCurrentDeviceTrust();
            const sessionSetup = await this.prepareOutboundSession();
            const unsigned: Omit<JoinIntroduction, 'signature'> = {
                version: 1,
                type: 'join-introduction',
                eventId: crypto.randomUUID(),
                conversationId: this.roomId,
                senderAddress: this.localAddress!,
                identityCommitment: this.localIdentityId!,
                createdAt: Date.now(),
            };
            const event: JoinIntroduction = {
                ...unsigned,
                signature: canonicalSignatureEncoding(await this.runtime.signControlEvent(canonicalJoinIntroduction(unsigned))),
            };
            const introductionPayload = new Uint8Array(encodeJoinIntroduction(event));
            const contact = await this.getContact();
            const usesRoomMessageV1 = true;
            if (usesRoomMessageV1 && (!this.localIdentityId || !contact?.identityId || contact.changeStatus !== 'unchanged')) {
                throw new Error('Stable identities are required for room-bound message delivery.');
            }
            const plaintext = usesRoomMessageV1
                ? encodeRoomMessageV1({
                    roomId: this.roomId,
                    senderIdentityReference: this.localIdentityId!,
                    recipientIdentityReference: contact!.identityId,
                    eventId: event.eventId,
                    kind: 'join-introduction',
                    payload: introductionPayload,
                })
                : introductionPayload;
            let envelope: EncryptedEnvelope;
            try { envelope = await this.runtime.encryptAndCommitOutbound('message', plaintext.buffer.slice(plaintext.byteOffset, plaintext.byteOffset + plaintext.byteLength) as ArrayBuffer, async (exactEnvelope, sessionId) => {
                const recordBytes = await this.storage.read(JOIN_INTRODUCTION_RECORD, this.roomId!);
                const current = parseJoinIntroductionRecord(recordBytes);
                if (!current || current.recipientAddress !== this.remoteAddress || current.recipientIdentityCommitment !== this.remoteIdentityCommitment || current.envelope) {
                    throw new Error('Saved join introduction changed before it could be committed.');
                }
                const next: JoinIntroductionRecord = { ...current, clientId: event.eventId, envelope: exactEnvelope, senderOrigin: SENDER_ORIGIN, state: 'PENDING_LOCAL',
                    ...(usesRoomMessageV1 ? { roomMessageVersion: 1 as const } : {}) };
                const updates: SecureRecordUpdate[] = [
                    { recordType: JOIN_INTRODUCTION_RECORD, recordId: this.roomId!, expected: recordBytes, next: asBytes(next) },
                ];
                if (sessionSetup) {
                    updates.push(await this.modes.prepareWrite(this.roomId!, { sessionId, remoteAddress: this.remoteAddress }));
                    const auditBytes = await this.storage.read(SESSION_AUDIT_RECORD, this.roomId!);
                    updates.push({ recordType: SESSION_AUDIT_RECORD, recordId: this.roomId!, expected: auditBytes,
                        next: asBytes({ version: 1, classification: 'active-established', direction: 'outbound', origin: 'join' } satisfies SessionAudit) });
                }
                return updates;
            }, sessionSetup ? { conversationId: this.roomId, ...sessionSetup } : undefined); }
            finally {
                introductionPayload.fill(0);
                if (plaintext !== introductionPayload) plaintext.fill(0);
            }
            record = { ...record, clientId: event.eventId, envelope, senderOrigin: SENDER_ORIGIN, state: 'PENDING_LOCAL',
                ...(usesRoomMessageV1 ? { roomMessageVersion: 1 as const } : {}) };
        }
        await this.assertCurrentDeviceTrust();
        if (!record.envelope) throw new Error('Saved join introduction ciphertext is unavailable.');
        const result = await this.delivery.submit(record.envelope, this.remoteAddress);
        const latestBytes = await this.storage.read(JOIN_INTRODUCTION_RECORD, this.roomId);
        const latest = parseJoinIntroductionRecord(latestBytes);
        if (latest && latest.clientId === record.clientId && latest.state !== 'ESTABLISHED') {
            await this.storage.write(JOIN_INTRODUCTION_RECORD, this.roomId, asBytes({ ...latest, relayId: result.id, state: 'PENDING_REMOTE' }));
        }
        if (result.id && this.earlyJoinIntroductionDeliveries.delete(result.id)) await this.acceptDelivery(result.id);
    }

    public async retryPending(): Promise<void> {
        if (this.sessionHealth === 'unhealthy') return;
        if (!this.roomId) return;
        await this.deliveryMutex.runExclusive(async () => {
            let pending = await this.readPending();
            if (pending.some((item) => item.encryptAgain) && Date.now() >= this.resendBlockedUntil) {
                // Left over from an interrupted repair, or no key was free then. Anything still marked is skipped below.
                try { await this.encryptResendSet(); } catch { this.resendBlockedUntil = Date.now() + RESEND_RETRY_MS; }
                pending = await this.readPending();
            }
            const contact = await this.getContact();
            const floor = this.roomId && contact?.identityId ? await readRoomMessageVersionFloor(this.storage, this.roomId, contact.identityId) : 0;
            const safePending = floor >= 1 ? await this.holdLegacyPending(pending) : pending;
            const renewal = this.sessionHealth === 'renewal-pending'
                ? parseSessionRenewal(await this.storage.read(SESSION_RENEWAL_RECORD, this.roomId!)) : undefined;
            const activeTransport = this.transport.activeTransport();
            try {
                await this.delivery.retry({
                    pending: safePending,
                    recipientRoutingId: this.remoteAddress,
                    skip: (item) => Boolean(item.terminallyRejected || item.heldNotSentSecurely || item.encryptAgain) || contact?.changeStatus !== 'unchanged' || !contact.identityId ||
                        item.recipientIdentityReference !== contact.identityId ||
                        // P1-5: a queued file reference waits until the contact is verified again; text keeps flowing.
                        (item.requiresVerifiedContact === true && contact.verification !== 'verified') ||
                        (this.sessionHealth === 'renewal-pending' && item.clientId !== renewal?.clientId) ||
                        (this.transport.activeTransport()?.requiresRoomMessageV1 === true && item.roomMessageVersion !== 1),
                    beforeSubmit: async (item) => {
                        await this.assertCurrentDeviceTrust();
                        const current = await this.getContact();
                        if (current?.changeStatus !== 'unchanged' || !current.identityId || current.identityId !== contact?.identityId) {
                            throw numberChanged('Review this contact’s changed identity before sending queued messages.');
                        }
                        if (item.requiresVerifiedContact === true && current.verification !== 'verified') throw checkRequired('Verify this contact before sending queued files.');
                        const currentFloor = await readRoomMessageVersionFloor(this.storage, this.roomId!, current.identityId);
                        activeTransport?.setAuthenticatedMessageVersionFloor?.(currentFloor >= 1 ? 1 : 0);
                        testOnlyDeliveryStage('relay-dispatch');
                    },
                    persist: async (nextPending) => {
                        await this.storage.write(OUTBOX_RECORD, this.roomId!, asBytes(nextPending));
                        for (const item of nextPending) {
                            if (item.clientId && item.relayId && item.roomMessageVersion === 1) {
                                testOnlyMessageFlow(item.clientId, this.roomId!, 'relay-accepted-and-correlated', { relayId: item.relayId, state: 'relay-acknowledged' });
                                if (!item.terminallyRejected && !item.heldNotSentSecurely) this.deliveryObserver?.(item.clientId, 'stored');
                            }
                        }
                    },
                    onTerminalRejection: (item) => {
                        item.terminallyRejected = true;
                        if (item.clientId) this.deliveryObserver?.(item.clientId, item.heldNotSentSecurely ? 'held' : 'rejected');
                    },
                });
            } finally { activeTransport?.setAuthenticatedMessageVersionFloor?.(0); }
        });
    }

    /** Legacy ciphertext is durably held before any retry can submit it after the floor is raised. */
    private async holdLegacyPending(pending: PendingEnvelope[]): Promise<PendingEnvelope[]> {
        if (!this.roomId) return pending;
        let current = pending;
        for (let attempt = 0; attempt < 8; attempt += 1) {
            const held = current.filter((item) => !item.roomMessageVersion && !item.heldNotSentSecurely && !item.terminallyRejected);
            if (held.length === 0) return current;
            const expected = await this.storage.read(OUTBOX_RECORD, this.roomId);
            current = parseList<PendingEnvelope>(expected);
            const next = current.map((item) => !item.roomMessageVersion && !item.terminallyRejected ? { ...item, heldNotSentSecurely: true as const } : item);
            if (!this.storage.compareAndSwapRecords) throw new Error('Atomic secure outbox hold is unavailable.');
            if (await this.storage.compareAndSwapRecords([{ recordType: OUTBOX_RECORD, recordId: this.roomId, expected, next: asBytes(next) }])) {
                next.filter((item) => item.heldNotSentSecurely && !current.some((prior) => prior.clientId === item.clientId && prior.heldNotSentSecurely))
                    .forEach((item) => { if (item.clientId) this.deliveryObserver?.(item.clientId, 'held'); });
                return next;
            }
            current = parseList<PendingEnvelope>(await this.storage.read(OUTBOX_RECORD, this.roomId));
        }
        throw new Error('Outbox changed too often to apply the secure hold.');
    }

    public async isHeldNotSentSecurely(clientId: string): Promise<boolean> {
        return (await this.readPending()).some((item) => item.clientId === clientId && item.heldNotSentSecurely === true);
    }

    public async heldNotSentSecurelyClientIds(): Promise<string[]> {
        return (await this.readPending()).flatMap((item) => item.heldNotSentSecurely && item.clientId ? [item.clientId] : []);
    }

    public async isTerminallyRejected(clientId: string): Promise<boolean> {
        return (await this.readPending()).some((item) => item.clientId === clientId && item.terminallyRejected === true);
    }

    public async acceptDelivery(relayId: string): Promise<void> {
        if (!this.roomId) return;
        await this.deliveryMutex.runExclusive(async () => {
            const introBytes = await this.storage.read(JOIN_INTRODUCTION_RECORD, this.roomId!);
            const introduction = parseJoinIntroductionRecord(introBytes);
            if (introduction?.relayId === relayId && introduction.state !== 'ESTABLISHED') {
                await this.storage.write(JOIN_INTRODUCTION_RECORD, this.roomId!, asBytes({ ...introduction, state: 'ESTABLISHED' }));
                this.joinIntroductionPending = false;
                if (introduction.clientId) this.deliveryObserver?.(introduction.clientId, 'accepted');
            } else if (introduction?.envelope && introduction.clientId && !introduction.relayId &&
                (introduction.state === 'PENDING_LOCAL' || introduction.state === 'PENDING_REMOTE')) {
                // The authenticated recipient acceptance can race the submit
                // response that carries the relay id. Hold only this bounded,
                // room-local correlation until the exact submission returns.
                this.earlyJoinIntroductionDeliveries.add(relayId);
                while (this.earlyJoinIntroductionDeliveries.size > 32) {
                    const oldest = this.earlyJoinIntroductionDeliveries.values().next().value;
                    if (oldest === undefined) break;
                    this.earlyJoinIntroductionDeliveries.delete(oldest);
                }
            }
            const pending = await this.readPending();
            const accepted = pending.find((item) => item.relayId === relayId);
            if (accepted?.clientId && accepted.roomMessageVersion === 1) {
                testOnlyMessageFlow(accepted.clientId, this.roomId!, 'sender-delivery-callback-correlated', { relayId, state: 'recipient-received-callback' });
            }
            if (accepted?.terminallyRejected || accepted?.heldNotSentSecurely) return;
            const next = pending.filter((item) => item.relayId !== relayId);
            if (next.length !== pending.length) await this.storage.write(OUTBOX_RECORD, this.roomId!, asBytes(next));
            const renewal = parseSessionRenewal(await this.storage.read(SESSION_RENEWAL_RECORD, this.roomId!));
            if (accepted?.clientId && renewal?.clientId === accepted.clientId) {
                await this.storage.delete(SESSION_RENEWAL_RECORD, this.roomId!);
                this.sessionHealth = 'healthy';
                this.sessionHealthObserver?.('healthy');
            }
            if (accepted?.clientId) this.deliveryObserver?.(accepted.clientId, 'accepted');
        });
    }

    public async rejectDelivery(relayId: string): Promise<void> {
        if (!this.roomId) return;
        await this.deliveryMutex.runExclusive(async () => {
            const introBytes = await this.storage.read(JOIN_INTRODUCTION_RECORD, this.roomId!);
            const introduction = parseJoinIntroductionRecord(introBytes);
            if (introduction?.relayId === relayId && introduction.state !== 'ESTABLISHED') {
                await this.storage.write(JOIN_INTRODUCTION_RECORD, this.roomId!, asBytes({ ...introduction, state: 'FAILED_OR_UNSUPPORTED' }));
            }
            const pending = await this.readPending();
            const rejected = pending.find((item) => item.relayId === relayId);
            if (!rejected || rejected.terminallyRejected) return;
            rejected.terminallyRejected = true;
            await this.storage.write(OUTBOX_RECORD, this.roomId!, asBytes(pending));
            if (rejected.clientId) this.deliveryObserver?.(rejected.clientId, rejected.heldNotSentSecurely ? 'held' : 'rejected');
        });
    }

    public async getContact(): Promise<StoredContactIdentity | undefined> {
        return this.remoteAddress ? this.registry.get(this.remoteAddress) : undefined;
    }

    /** Passive call-listener restoration must not create an outbound Olm session. */
    public hasEstablishedSession(): boolean {
        return Boolean(this.runtime.activeSessionId);
    }

    public getSessionHealth(): 'healthy' | 'unhealthy' | 'renewal-pending' {
        return this.sessionHealth;
    }

    public onSessionHealthUpdate(observer: (health: 'healthy' | 'unhealthy' | 'renewal-pending') => void): void {
        this.sessionHealthObserver = observer;
    }

    /** Explicit, peer-verified renewal retains every old vault record and waits for accepted encrypted delivery. */
    public async prepareVerifiedSessionRenewal(confirmed: boolean): Promise<void> {
        if (!confirmed || this.sessionHealth !== 'unhealthy' || !this.roomId || !this.remoteAddress || !this.capability) {
            throw new Error('Session renewal requires explicit contact verification.');
        }
        await this.assertCurrentDeviceTrust();
        const pinned = await this.registry.get(this.remoteAddress);
        if (!pinned || pinned.verification !== 'verified' || pinned.changeStatus !== 'unchanged') throw checkRequired('The contact is not verified.');
        const bundle = validateVodozemacPublicBundle(await fetchVodozemacBundle(this.roomId, this.capability, this.remoteAddress));
        if (await fingerprintVodozemacIdentity(bundle.identity) !== pinned.identityId) throw numberChanged('The verified contact identity changed.');
        const modeBytes = await this.storage.read('conversation-protocol', this.roomId);
        if (!modeBytes || !this.storage.compareAndSwapRecords) throw new Error('Atomic session renewal is unavailable.');
        const mode = JSON.parse(decoder.decode(modeBytes)) as Record<string, unknown>;
        if (typeof mode.sessionId !== 'string' || !mode.sessionId || await this.storage.read('vodozemac-session', this.roomId)) {
            throw new Error('The saved session state changed; renewal must be reviewed again.');
        }
        const nextMode = { ...mode };
        delete nextMode.sessionId;
        const repairBytes = await this.storage.read(SESSION_REPAIR_RECORD, this.roomId);
        const changed = await this.storage.compareAndSwapRecords([
            { recordType: 'conversation-protocol', recordId: this.roomId, expected: modeBytes, next: asBytes(nextMode) },
            // K3-304: renewed by hand, so what is wanted gets a new 7 days, and nothing is known about the lost session.
            ...(repairBytes ? [{ recordType: SESSION_REPAIR_RECORD, recordId: this.roomId, expected: repairBytes,
                next: encodeRepairState({ ...afterPerson(settledState(parseRepairState(repairBytes), Date.now()), Date.now()), origin: undefined }) }] : []),
            { recordType: SESSION_RENEWAL_RECORD, recordId: this.roomId, expected: undefined,
                next: asBytes({ version: 1, previousSessionId: mode.sessionId } satisfies SessionRenewal) },
        ]);
        if (!changed) throw new Error('Session renewal state changed; try again.');
        this.sessionHealth = 'renewal-pending';
        this.sessionHealthObserver?.('renewal-pending');
    }

    /**
     * Creates the only call composition available to a modern conversation.
     * A ready modern session, stable routing identities, and an explicitly
     * verified contact are all required; legacy conversations cannot reach
     * this boundary because they do not own a ModernConversation instance.
     */
    /**
     * Rings the contact's phone while it is closed (content-free push through the relay). Best effort: it never throws and the
     * caller must not wait for it. 'unknown' also covers a relay that does not know the event.
     */
    public async requestCallWake(kind: 'ring' | 'cancel', wakeId: string): Promise<'present' | 'absent' | 'unknown'> {
        if (!this.remoteAddress) return 'unknown';
        try { return await this.transport.activeTransport()?.requestCallWake?.(kind, wakeId, this.remoteAddress) ?? 'unknown'; } catch { return 'unknown'; }
    }

    /** Short-lived TURN servers for a call with this contact, or [] (TURN off, older relay, or any failure). */
    public async requestCallRelay(): Promise<CallRelayIceServer[]> {
        try { return await this.transport.activeTransport()?.requestCallRelay?.() ?? []; } catch { return []; }
    }

    /** Resolves true when the contact joins the room (for example after their phone woke and unlocked). */
    public waitForPeerJoin(timeoutMs: number): { promise: Promise<boolean>; cancel: () => void } {
        const waiter = this.transport.activeTransport()?.waitForPeerJoin?.(timeoutMs);
        return waiter ?? { promise: Promise.resolve(false), cancel: () => undefined };
    }

    public async createAuthenticatedCallComposition(refreshSessionBinding = false): Promise<AuthenticatedCallComposition> {
        if (this.sessionHealth !== 'healthy') throw new Error('The encrypted session needs verified renewal before calling.');
        if (!this.roomId || !this.localAddress || !this.localIdentityId || !this.remoteAddress) {
            throw new Error('Modern conversation is not ready for calling.');
        }
        await this.assertCurrentDeviceTrust();
        const contact = await this.registry.get(this.remoteAddress, false);
        if (!contact || contact.changeStatus !== 'unchanged' || contact.verification !== 'verified') {
            throw checkRequired('Verify this contact before starting a call.');
        }
        if (this.callComposition && !refreshSessionBinding) return this.callComposition;
        // Calls use the established conversation session for encrypted
        // signaling. Do not create an outbound session just to prepare call
        // support: both peers may do so independently before the first
        // message, leaving neither able to decrypt the other's first
        // pre-key message. Messaging (or an authenticated inbound message)
        // must establish the shared session first.
        if (!this.runtime.activeSessionId) {
            throw new Error('Send or receive a secure message before starting a call.');
        }
        // A refresh must not replace a composition holding a live call: incoming signals follow the newest composition,
        // so the ringing call would be stranded ("Incoming call is unavailable" on Accept). No await from here to the swap.
        if (this.callComposition && this.callComposition.repository.hasLiveCall()) return this.callComposition;
        const localParticipant: CallParticipant = { participantId: this.localAddress, identityId: this.localIdentityId, verification: 'verified' };
        const remoteParticipant: CallParticipant = { participantId: this.remoteAddress, identityId: contact.identityId, verification: contact.verification };
        const identity = new VerifiedCallIdentityVerifier(
            new Set([localParticipant.participantId, remoteParticipant.participantId]),
            new Map([[localParticipant.participantId, localParticipant.verification], [remoteParticipant.participantId, remoteParticipant.verification]]),
            async () => {
                if (this.sessionHealth !== 'healthy') return 'unknown';
                const current = await this.registry.get(remoteParticipant.participantId, false);
                if (!current || current.identityId !== remoteParticipant.identityId) return 'unknown';
                if (current.changeStatus !== 'unchanged') return 'changed-pending-review';
                return current.verification;
            },
        );
        const composition = createAuthenticatedCallComposition({
            session: this.runtime.getAuthenticatedSession(),
            transport: this.transport,
            conversationId: this.roomId,
            localIdentityId: this.localIdentityId,
            localParticipantId: this.localAddress,
            remoteParticipant,
            identity,
            deviceTrust: this.deviceTrust!,
            signalProofs: { warm: () => this.signalProofs?.warm(this.roomId ? { conversationId: this.roomId } : undefined), cool: () => this.signalProofs?.cool() },
        });
        this.callComposition = composition;
        this.callSignalTransport = composition.signalTransport;
        const transport = composition.signalTransport;
        await this.pendingCallSignals.drain(async (held) => {
            if (this.callSignalTransport !== transport) return;
            if ('plaintext' in held) await transport.receivePlaintext(held.plaintext); else await transport.receive(held.envelope);
            testOnlyCallSignalStage('call-signal-replayed');
        });
        return composition;
    }

    /** Creates the only synchronization boundary available to a modern conversation. */
    public async createSyncController(persistence: SyncPersistence = new SecureSyncPersistence(this.storage)): Promise<RuntimeSyncController> {
        if (persistence.durable !== true || typeof persistence.transaction !== 'function') throw new Error('Durable sync persistence is required.');
        await this.assertCurrentDeviceTrust();
        if (!this.userScope || !this.localDeviceId) throw new Error('Modern conversation is not ready for synchronization.');
        if (!this.syncController) {
            const controller = new RuntimeSyncController(this.userScope, this.localDeviceId, this.deviceTrust!, persistence);
            await controller.recover();
            this.syncController = controller;
        }
        return this.syncController;
    }

    public async authorizeSync(authorization: SyncAuthorization, persistence: SyncPersistence): Promise<RuntimeSyncController> {
        const controller = await this.createSyncController(persistence);
        await controller.authorize(authorization);
        return controller;
    }

    /** Returns a sync transport only for the active verified modern session. */
    public async createAuthenticatedSyncTransport(binding: Omit<SyncSessionBinding, 'session'>): Promise<AuthenticatedSyncTransport> {
        binding = Object.freeze({ ...binding });
        await this.assertCurrentDeviceTrust();
        if (!this.roomId || !this.localAddress || !this.localIdentityId || !this.remoteAddress) throw new Error('Modern conversation is not ready for synchronization.');
        if (!this.runtime.getAuthenticatedSession()) throw new Error('Authenticated sync session is unavailable.');
        const contact = await this.registry.get(this.remoteAddress);
        const state = await this.deviceTrust!.snapshot();
        const peer = state.list.devices.find((device) => device.deviceId === binding.peerDeviceId && device.state === 'active');
        const sessionBinding = `${this.roomId}:${this.runtime.activeSessionId}`;
        if (!contact || !peer || peer.publicIdentityReference !== contact.identityId || contact.verification !== 'verified' || contact.changeStatus !== 'unchanged' || binding.sessionBinding !== sessionBinding || binding.peerIdentityReference !== contact.identityId || binding.localIdentityReference !== this.localIdentityId) throw new Error('Authenticated sync identity rejected.');
        const controller = this.syncController;
        if (!controller || !this.capability) throw new Error('Durable sync controller is required.');
        const baseUrl = configContext().baseUrl;
        if (!baseUrl) throw new Error('Sync relay configuration is unavailable.');
        this.syncRelay?.close();
        let authenticated: AuthenticatedSyncTransport;
        const verifyPeer = async (): Promise<void> => {
            await this.assertCurrentDeviceTrust();
            const currentContact = await this.registry.get(this.remoteAddress!);
            if (currentContact?.verification !== 'verified' || currentContact.changeStatus !== 'unchanged' || currentContact.identityId !== binding.peerIdentityReference) throw new Error('Sync peer changed.');
        };
        const relay = new SocketSyncRelay(baseUrl, this.roomId, this.localAddress, this.capability, this.remoteAddress, async (envelope) => {
            await verifyPeer();
            const frame = await authenticated.receive(envelope, binding.peerDeviceId);
            await controller.receiveAuthenticated(frame);
        });
        authenticated = new AuthenticatedSyncTransport({ ...binding, session: this.runtime.getAuthenticatedSession() }, { send: async (envelope) => { await verifyPeer(); await relay.send(envelope); } }, this.userScope!, this.localDeviceId!, this.deviceTrust!);
        this.syncRelay = relay;
        return authenticated;
    }

    /** Product composition for durable membership and group-key epoch updates. */
    public async createGroupSecurityRuntime(): Promise<{ runtime: GroupSecurityRuntime; localContext: AuthenticatedDeviceContext; keys: SecureStorageGroupRuntimeAdapter }> {
        await this.assertCurrentDeviceTrust();
        if (!this.groupAdapter) this.groupAdapter = new SecureStorageGroupRuntimeAdapter(this.storage);
        if (!this.groupRuntime) this.groupRuntime = new GroupSecurityRuntime(this.groupAdapter, this.groupAdapter);
        return { runtime: this.groupRuntime, localContext: this.deviceContext(), keys: this.groupAdapter };
    }

    /** Product recovery composition backed by the same encrypted atomic vault. */
    public async createRecoveryRuntime(): Promise<RecoveryRuntime> {
        await this.assertCurrentDeviceTrust();
        if (!this.recoveryRuntime) this.recoveryRuntime = createProductionRecoveryRuntime(this.storage);
        return this.recoveryRuntime;
    }

    public async verifyContact(confirmed: boolean, expectedIdentity?: string): Promise<void> {
        if (!confirmed || !this.remoteAddress) throw new Error('Confirm the comparison before verifying this contact.');
        await this.registry.markVerified(this.remoteAddress, expectedIdentity ?? (await this.registry.get(this.remoteAddress))?.identityId);
        // K3-304: a chat that gave up may ask again after the person checked the contact.
        if (await this.changeRepairState((state) => state.pendingSince === undefined && state.troubleSince === undefined ? undefined : afterPerson(state, Date.now())).catch(() => false)) void this.sendPendingRepairRequest();
    }

    public async unverifyContact(): Promise<void> {
        if (!this.remoteAddress) throw new Error('No contact is open.');
        await this.registry.markUnverified(this.remoteAddress);
    }

    /** Explicitly accepts a changed public identity; the prior session is discarded and a fresh pre-key flow is required. */
    public async acceptChangedIdentity(): Promise<void> {
        this.syncRelay?.close();
        if (!this.roomId || !this.remoteAddress) throw new Error('No changed contact is open.');
        // Before the new key counts: a session kept from the old one must never open a message or come back for it.
        await this.storage.delete(SESSION_ARCHIVE_RECORD, this.roomId);
        await this.storage.delete(SESSION_REPAIR_RECORD, this.roomId);
        await this.registry.acceptPendingChange(this.remoteAddress);
        await this.storage.delete('vodozemac-session', this.roomId);
        await this.storage.delete(SESSION_AUDIT_RECORD, this.roomId);
        await this.modes.write(this.roomId, { sessionId: undefined });
        this.runtime.close();
        this.callComposition = undefined;
        this.callSignalTransport = undefined; this.pendingCallSignals.clear();
        this.syncController = undefined;
        this.groupRuntime = undefined;
        this.groupAdapter = undefined;
        this.recoveryRuntime = undefined;
    }

    public async close(lockStorage = true): Promise<void> {
        const diagnostics = globalThis as typeof globalThis & { __k3ncryptRequestSignedSessionRepair?: (options?: { mode?: TestOnlyRepairMode }) => Promise<boolean> };
        if (this.testOnlyRepairHook && diagnostics.__k3ncryptRequestSignedSessionRepair === this.testOnlyRepairHook) delete diagnostics.__k3ncryptRequestSignedSessionRepair;
        this.testOnlyRepairHook = undefined;
        this.repairPeerWait?.cancel();
        this.repairPeerWait = undefined;
        this.syncRelay?.close();
        if (this.retryTimer) clearInterval(this.retryTimer);
        await this.roomTransport?.close();
        // A transport may already have delivered more envelopes than the old
        // conversation can drain. Cancel only its queued receive lock requests
        // so a newly selected instance is not starved by a retired listener.
        this.inboundLockAbort.abort();
        this.runtime.close();
        this.callComposition = undefined;
        this.callSignalTransport = undefined; this.pendingCallSignals.clear();
        this.syncController = undefined;
        const browserWindow = (globalThis as typeof globalThis & { window?: { removeEventListener?: (event: string, handler: () => void) => void } }).window;
        if (this.unloadHandler && browserWindow?.removeEventListener) {
            browserWindow.removeEventListener('beforeunload', this.unloadHandler);
            browserWindow.removeEventListener('pagehide', this.unloadHandler);
        }
        this.unloadHandler = undefined;
        this.releaseFallbackLease();
        if (lockStorage) this.storage.lock();
    }

    public async delete(): Promise<void> {
        if (!this.roomId || !this.capability) throw new Error('No modern conversation is open.');
        await deleteLink({ channelID: this.roomId, controlCapability: this.capability });
        await this.storage.delete(OUTBOX_RECORD, this.roomId);
        await this.storage.delete(SEEN_RECORD, this.roomId);
        await this.storage.delete(SESSION_AUDIT_RECORD, this.roomId);
        await this.storage.delete('vodozemac-session', this.roomId);
        await this.storage.delete('conversation-protocol', this.roomId);
        if (this.remoteAddress) await this.storage.delete('contact-identity', this.remoteAddress);
        await this.close();
    }

    /**
     * Audits pre-direction session records before restoring them. Older
     * conversation records do not say whether their session was created on
     * join, on first send, or on first receive. Keep those records unless a
     * durable audit marker proves they are an unused join-created outbound
     * session. Message evidence upgrades an unmarked record to preserved
     * history; absence of evidence alone is deliberately not deletion proof.
     */
    private async auditAndMigratePersistedSession(conversationId: string, sessionId: string): Promise<boolean> {
        const auditBytes = await this.storage.read(SESSION_AUDIT_RECORD, conversationId);
        const audit = parseSessionAudit(auditBytes);
        if (audit?.classification === 'unused-outbound' && audit.direction === 'outbound' && audit.origin === 'join') {
            const modeBytes = await this.storage.read('conversation-protocol', conversationId);
            if (!modeBytes || !auditBytes || !this.storage.compareAndSwapRecords) return false;
            const mode = JSON.parse(decoder.decode(modeBytes)) as Record<string, unknown>;
            if (mode.version !== 1 || mode.mode !== 'modern' || mode.sessionId !== sessionId) return false;
            const modeWithoutSession = { ...mode };
            delete modeWithoutSession.sessionId;
            const retired: SessionAudit = { version: 1, classification: 'retired-unused-outbound', direction: 'outbound', origin: 'join' };
            const transitioned = await this.storage.compareAndSwapRecords([
                { recordType: 'conversation-protocol', recordId: conversationId, expected: modeBytes, next: asBytes(modeWithoutSession) },
                { recordType: SESSION_AUDIT_RECORD, recordId: conversationId, expected: auditBytes, next: asBytes(retired) },
            ]);
            if (!transitioned) return false;
            await this.cleanupRetiredSession(conversationId);
            return true;
        }
        if (audit) return false;

        const [seenBytes, outboxBytes, messageBytes] = await Promise.all([
            this.storage.read(SEEN_RECORD, conversationId),
            this.storage.read(OUTBOX_RECORD, conversationId),
            this.storage.read('product-messages', conversationId),
        ]);
        const seen = parseList<string>(seenBytes);
        const outbox = parseList<PendingEnvelope>(outboxBytes);
        let hasProductHistory = false;
        if (messageBytes) {
            const messages: unknown = JSON.parse(decoder.decode(messageBytes));
            if (!Array.isArray(messages)) throw new Error('Saved conversation history is invalid.');
            hasProductHistory = messages.length > 0;
        }
        const classification: SessionAudit['classification'] = seen.length > 0 || outbox.length > 0 || hasProductHistory
            ? 'session-with-message-history'
            : 'legacy-unclassified';
        const migrationAudit: SessionAudit = { version: 1, classification };
        await this.storage.write(SESSION_AUDIT_RECORD, conversationId, asBytes(migrationAudit));
        // sessionId is intentionally read/validated here so malformed or
        // incomplete mode records cannot be treated as migration candidates.
        if (!sessionId) throw new Error('Persisted conversation session identity is missing.');
        return false;
    }

    private async cleanupRetiredSession(conversationId: string): Promise<void> {
        const audit = parseSessionAudit(await this.storage.read(SESSION_AUDIT_RECORD, conversationId));
        if (audit?.classification !== 'retired-unused-outbound' && audit?.classification !== 'retired-for-repair') return;
        await this.storage.delete('vodozemac-session', conversationId);
        await this.storage.delete(SESSION_AUDIT_RECORD, conversationId);
    }

    private receive(envelope: EncryptedEnvelope, senderAddress?: string, relayId?: string): Promise<boolean> {
        return this.receiveMutex.runExclusive(() => this.receiveUnlocked(envelope, senderAddress, relayId));
    }

    private async decideInbound(envelope: EncryptedEnvelope, senderAddress?: string, relayId?: string): Promise<InboundTransportDecision> {
        try {
            const accepted = this.connecting
                ? await this.receive(envelope, senderAddress, relayId)
                : await this.withTabLock(this.roomId ?? 'unknown', () => this.receive(envelope, senderAddress, relayId), false, this.inboundLockAbort.signal);
            return accepted ? { outcome: 'accepted' } : { outcome: 'retryable' };
        } catch (error) {
            return error instanceof PermanentInboundRejection
                ? { outcome: 'permanent-rejection', reasonClass: error.reasonClass }
                : { outcome: 'retryable' };
        }
    }

    private async receiveUnlocked(envelope: EncryptedEnvelope, senderAddress?: string, relayId?: string): Promise<boolean> {
        if (this.sessionHealth === 'unhealthy') return false;
        this.lastInboundFailureCategory = undefined;
        let senderFingerprint: string | undefined;
        await this.testOnlyRecordInboundStage('received');
        try {
            try { await this.assertCurrentDeviceTrust(); }
            catch (error) { this.lastInboundFailureCategory = 'device-trust-failure'; throw error; }
            if (!this.roomId || !this.capability || !senderAddress || (this.remoteAddress && senderAddress !== this.remoteAddress)) {
                this.lastInboundFailureCategory = 'routing-mismatch';
                await this.testOnlyRecordInboundStage('received', undefined, this.lastInboundFailureCategory);
                return false;
            }
            if (this.transport.activeTransport()?.requiresRoomMessageV1) {
                const contact = await this.getContact();
                if (!contact || contact.verification !== 'verified' || contact.changeStatus !== 'unchanged' || contact.contactId !== senderAddress) {
                    this.lastInboundFailureCategory = 'identity-changed';
                    throw new PermanentInboundRejection('identity-changed');
                }
            }
            let wireText: string;
            try { wireText = firstMessage(envelope); }
            catch (error) { this.lastInboundFailureCategory = 'malformed-envelope'; throw error; }
            this.lastInboundFailureCategory = undefined;
            await this.testOnlyRecordInboundStage('parsed');
            const m1 = await envelopeIdForEnvelope(this.roomId, envelope);
            const legacyDigest = await this.digest(envelope);
            const seenBytes = await this.storage.read(SEEN_RECORD, this.roomId);
            const [m1ReplayState, roomMessageReplayState] = await Promise.all([
                loadReplayState(this.storage, M1_SEEN_RECORD, this.roomId, parseM1Seen, isM1ReplayEntry),
                loadReplayState(this.storage, ROOM_MESSAGE_SEEN_RECORD, this.roomId, parseRoomMessageSeen, isRoomMessageReplayEntry),
            ]);
            const seen = parseList<string>(seenBytes);
            const m1Seen = m1ReplayState.items;
            const roomMessageSeen = roomMessageReplayState.items;
            if (seen.includes(legacyDigest) || m1Seen.includes(m1)) {
                await this.testOnlyRecordInboundStage('persisted');
                await this.testOnlyRecordInboundStage('acknowledged');
                return true;
            }
            let firstSession = !this.runtime.activeSessionId;
            const priorSessionId = this.runtime.activeSessionId;
            let onCurrent = true; // the message opened on the current session, not on a kept or a new one
            let bundle: ReturnType<typeof validateVodozemacPublicBundle> | undefined;
            if (firstSession) {
                try { bundle = await this.fetchPinnedPeerBundle(senderAddress); }
                catch (error) { this.lastInboundFailureCategory = 'prekey-session-lookup-failure'; throw error; }
                const pinned = await this.registry.get(senderAddress);
                senderFingerprint = await fingerprintVodozemacIdentity(bundle.identity);
                if (pinned && (pinned.identityId !== senderFingerprint || pinned.changeStatus !== 'unchanged')) {
                    this.lastInboundFailureCategory = 'sender-identity-mismatch';
                    await this.testOnlyRecordInboundStage('parsed', senderFingerprint, this.lastInboundFailureCategory);
                    throw new PermanentInboundRejection('identity-changed');
                }
            } else {
                const contact = this.remoteAddress ? await this.registry.get(this.remoteAddress) : undefined;
                if (contact && contact.changeStatus !== 'unchanged') {
                    this.lastInboundFailureCategory = 'sender-identity-mismatch';
                    await this.testOnlyRecordInboundStage('parsed', contact.identityId, this.lastInboundFailureCategory);
                    throw new PermanentInboundRejection('identity-changed');
                }
                // A saved invitation commitment is the provisional identity
                // scope when route/contact metadata needs authenticated repair.
                // The acceptance path verifies it against the fetched identity
                // before this event can commit.
                senderFingerprint = contact?.identityId ?? this.remoteIdentityCommitment;
            }
            await this.testOnlyRecordInboundStage('session-found', senderFingerprint);

            let acceptedPlan: InboundMessageAcceptancePlan | undefined;
            let afterCommitRouteRepair: (() => void | Promise<void>) | undefined;
            let heldOutboxClientIds: string[] = [];
            let authenticatedRawEventId: string | undefined;
            let sessionStart = false;
            this.sessionPlaced = false; this.repairStateMoved = false;
            const buildAcceptanceUpdates = async (plaintext: ArrayBuffer): Promise<readonly SecureRecordUpdate[]> => {
                let payload: Uint8Array;
                let authenticatedEventId: string | undefined;
                let authenticatedCommitment: string | undefined;
                let authenticatedWrapperVersion: number | undefined;
                if (!senderFingerprint) {
                    const identity = bundle?.identity ?? (await this.fetchPinnedPeerBundle(senderAddress)).identity;
                    senderFingerprint = await fingerprintVodozemacIdentity(identity);
                    if (this.remoteIdentityCommitment && senderFingerprint !== this.remoteIdentityCommitment) {
                        throw new Error('The authenticated sender identity does not match the saved invitation.');
                    }
                }
                const floorGuard = await prepareRoomMessageVersionFloorGuard(this.storage, this.roomId!, senderFingerprint!);
                if (floorGuard.floor > 1) throw new Error('This contact requires a newer secure message format.');
                try {
                    const decrypted = firstSession ? unframeFirstMessage(plaintext) : new Uint8Array(plaintext);
                    const decoded = decodeRoomMessage(decrypted, {
                        roomId: this.roomId!,
                        senderIdentityReference: senderFingerprint!,
                        recipientIdentityReference: this.localIdentityId!,
                    }, { requireRoomMessageV1: this.transport.activeTransport()?.requiresRoomMessageV1 === true || floorGuard.floor >= 1 });
                    payload = decoded.payload;
                    if (decoded.version === 'room-message-v1') {
                        if (this.transport.activeTransport()?.requiresRoomMessageV1 && decoded.kind === 'join-introduction') {
                            throw new PermanentInboundRejection('unsupported-message', 'Mux Stage 1B does not admit introductions.');
                        }
                        authenticatedWrapperVersion = 1;
                        authenticatedRawEventId = decoded.eventId;
                        sessionStart = decoded.kind === 'session-start';
                        const isIntroduction = startsWithBytes(payload, JOIN_INTRODUCTION_MAGIC);
                        const isAttachmentReference = startsWithBytes(payload, encoder.encode('k3ncrypt-file-'));
                        if ((decoded.kind === 'join-introduction') !== isIntroduction ||
                            (decoded.kind === 'attachment-reference') !== isAttachmentReference) {
                            throw new Error('Room message payload kind does not match its application payload.');
                        }
                        authenticatedEventId = await roomMessageEventId(this.roomId!, senderFingerprint!, decoded.eventId);
                        authenticatedCommitment = await roomMessageCommitment(decrypted);
                        testOnlyMessageFlow(decoded.eventId, this.roomId!, 'recipient-room-wrapper-authenticated', { ...(relayId ? { relayId } : {}), state: 'room-and-identities-validated' });
                    }
                } catch (error) {
                    this.lastInboundFailureCategory = 'message-frame-parsing-failure';
                    if (error instanceof RoomMessageDecodeError) {
                        // A future authenticated wrapper may become readable after an
                        // upgrade. Keep it retryable instead of irreversibly tombstoning
                        // the sender's potentially legitimate event.
                        if (error.failure === 'unsupported-version') throw error;
                        // Owner 2026-12-07 (K3-308 forward compatibility): an unknown frame kind is answered terminally.
                        // Held as retryable it would block every later message in the chat, because the relay's
                        // mailbox replay stops at a retryable delivery. The sender is told it was not delivered.
                        if (error.failure === 'unsupported-kind') throw new PermanentInboundRejection('unsupported-message', error.message);
                        const reasonClass = error.failure === 'legacy-forbidden'
                            ? 'unsupported-message' : 'authenticated-invalid';
                        throw new PermanentInboundRejection(reasonClass, error.message);
                    }
                    throw new PermanentInboundRejection('authenticated-invalid', error instanceof Error ? error.message : undefined);
                }
                const priorEvent = authenticatedEventId ? roomMessageSeen.find((item) => item.id === authenticatedEventId) : undefined;
                if (priorEvent && priorEvent.commitment !== authenticatedCommitment) {
                    this.lastInboundFailureCategory = 'message-frame-parsing-failure';
                    throw new PermanentInboundRejection('authenticated-invalid', 'Room message event ID was reused with different content.');
                }
                const authenticatedReplay = Boolean(priorEvent);
                let introduction: JoinIntroduction | undefined;
                try { introduction = parseJoinIntroduction(payload); }
                catch { this.lastInboundFailureCategory = 'message-frame-parsing-failure'; throw new PermanentInboundRejection('authenticated-invalid'); }
                const updates: SecureRecordUpdate[] = [];
                if (authenticatedReplay) {
                    // A new ciphertext may carry an already accepted authenticated event.
                    // Commit the ratchet and ciphertext marker, but do not repeat app effects.
                    if (firstSession) { // the first session still needs its id, or the next open does not find it
                        updates.push(await this.modes.prepareWrite(this.roomId!, { sessionId: this.runtime.activeSessionId, remoteAddress: senderAddress }),
                            { recordType: SESSION_AUDIT_RECORD, recordId: this.roomId!, expected: await this.storage.read(SESSION_AUDIT_RECORD, this.roomId!),
                                next: asBytes({ version: 1, classification: 'active-established', direction: 'inbound', origin: 'first-message' } satisfies SessionAudit) });
                    }
                } else if (introduction) {
                    const identity = bundle?.identity ?? (await this.fetchPinnedPeerBundle(senderAddress)).identity;
                    acceptedPlan = await this.acceptJoinIntroduction(introduction, senderAddress, identity);
                    updates.push(...acceptedPlan.updates);
                } else {
                    let text = '';
                    // K3-308 (ADR 0010 A2): a session start has no content. It commits the session, route and replay
                    // markers like a text message, but never reaches history, previews or alerts.
                    if (!sessionStart) {
                        try { text = strictMessageDecoder.decode(payload); }
                        catch { this.lastInboundFailureCategory = 'message-frame-parsing-failure'; throw new PermanentInboundRejection('authenticated-invalid'); }
                    }
                    await this.testOnlyRecordInboundStage('frame-parsed', senderFingerprint);
                    if (firstSession) {
                        if (this.remoteIdentityCommitment && this.remoteIdentityCommitment !== senderFingerprint) {
                            this.lastInboundFailureCategory = 'sender-identity-mismatch';
                            throw new PermanentInboundRejection('identity-changed');
                        }
                        const routePlan = await this.prepareAuthenticatedRouteUpdates(senderAddress, bundle!.identity, senderFingerprint!);
                        updates.push(...routePlan.updates);
                        afterCommitRouteRepair = routePlan.afterCommit;
                        const auditBytes = await this.storage.read(SESSION_AUDIT_RECORD, this.roomId!);
                        updates.push({
                            recordType: SESSION_AUDIT_RECORD,
                            recordId: this.roomId!,
                            expected: auditBytes,
                            next: asBytes({ version: 1, classification: 'active-established', direction: 'inbound', origin: 'first-message' } satisfies SessionAudit),
                        });
                    } else if (!this.remoteAddress || !(await this.getContact())) {
                        const restoredBundle = await this.fetchPinnedPeerBundle(senderAddress);
                        const restoredFingerprint = await fingerprintVodozemacIdentity(restoredBundle.identity);
                        if (this.remoteIdentityCommitment && this.remoteIdentityCommitment !== restoredFingerprint) {
                            this.lastInboundFailureCategory = 'sender-identity-mismatch';
                            throw new Error('The authenticated sender identity does not match the saved invitation.');
                        }
                        const routePlan = await this.prepareAuthenticatedRouteUpdates(senderAddress, restoredBundle.identity, restoredFingerprint);
                        updates.push(...routePlan.updates);
                        afterCommitRouteRepair = routePlan.afterCommit;
                    }
                    if (!sessionStart) {
                        if (!this.onMessage) {
                            this.lastInboundFailureCategory = 'persistence-failure';
                            throw new Error('Inbound message consumer is unavailable.');
                        }
                        acceptedPlan = await this.onMessage(text, authenticatedEventId ?? m1);
                        if (!acceptedPlan || !Array.isArray(acceptedPlan.updates)) {
                            this.lastInboundFailureCategory = 'persistence-failure';
                            throw new Error('Inbound message consumer did not prepare durable acceptance.');
                        }
                        updates.push(...acceptedPlan.updates);
                    }
                }

                const floorUpdate = authenticatedWrapperVersion === undefined
                    ? floorGuard.update
                    : (await prepareRoomMessageVersionFloorRaise(this.storage, this.roomId!, senderFingerprint!, authenticatedWrapperVersion)).update!;
                updates.push(floorUpdate);
                if (authenticatedWrapperVersion !== undefined) {
                    const outboxBytes = await this.storage.read(OUTBOX_RECORD, this.roomId!);
                    const outbox = parseList<PendingEnvelope>(outboxBytes);
                    const nextOutbox = outbox.map((item) => {
                        if (item.roomMessageVersion || item.terminallyRejected || item.heldNotSentSecurely) return item;
                        if (item.clientId) heldOutboxClientIds.push(item.clientId);
                        return { ...item, heldNotSentSecurely: true as const };
                    });
                    if (nextOutbox.some((item, index) => item !== outbox[index])) {
                        updates.push({ recordType: OUTBOX_RECORD, recordId: this.roomId!, expected: outboxBytes, next: asBytes(nextOutbox) });
                    }
                }

                // Legacy digests retain their existing count-bounded behavior. Authenticated
                // replay evidence is exact and segmented; old markers are never evicted.
                if (onCurrent) updates.push(...await this.openedOnCurrentUpdates(sessionStart, !firstSession));
                const nextLegacySeen = [...seen.slice(-(MAX_SEEN - 1)), legacyDigest];
                updates.push(
                    { recordType: SEEN_RECORD, recordId: this.roomId!, expected: seenBytes, next: asBytes(nextLegacySeen) },
                    ...prepareReplayAppend(M1_SEEN_RECORD, this.roomId!, m1ReplayState, [m1]),
                );
                if (authenticatedEventId && authenticatedCommitment && !priorEvent) {
                    updates.push(...prepareReplayAppend(ROOM_MESSAGE_SEEN_RECORD, this.roomId!, roomMessageReplayState,
                        [{ id: authenticatedEventId, commitment: authenticatedCommitment }]));
                }
                return updates;
            };

            // K3-308 (ADR 0010 "old session kept for inbound"): a normal message that no active session opens may be
            // from before the contact saw a repair request this device honoured. Try the archived sessions (newest
            // first); one that opens it is only read, or current again when the contact surely has it too (K3-304). A session
            // start that belongs to a kept session needs no permission, only a checked contact: it was accepted before.
            const openFromArchive = async (): Promise<boolean> => {
                if (isPreKeyWire(wireText) && !repairEligible(await this.getContact())) return false;
                const wasFirstSession = firstSession;
                firstSession = false; // an archived session is an established one: no first-message framing or route set-up
                onCurrent = false;
                let opened = false;
                try { opened = await this.openWithArchivedSession(envelope, buildAcceptanceUpdates, () => sessionStart); }
                finally { if (!opened) { firstSession = wasFirstSession; onCurrent = true; } }
                return opened;
            };
            try {
                if (firstSession && await openFromArchive()) {
                    // opened on an archived session
                } else if (firstSession) {
                    // ADR 0010 check finding 4: with no session, only a pre-key message can start one. A normal message no
                    // archived session opens can never be opened, so it is quarantined at once instead of held as retryable.
                    if (!isPreKeyWire(wireText)) throw new NoSessionForMessage();
                    await this.runtime.establishInboundSessionAndCommit(this.roomId, bundle!.identity.curve25519, wireText, buildAcceptanceUpdates);
                } else {
                    try { await this.runtime.decryptAndCommitInbound('message', envelope, buildAcceptanceUpdates); }
                    catch (error) {
                        const opensOnActive = !(error instanceof VodozemacBoundaryError && error.code === 'INVALID_CIPHERTEXT');
                        if (opensOnActive || !await openFromArchive()) throw error;
                    }
                }
            } catch (error) {
                const noSession = error instanceof NoSessionForMessage;
                const undecryptable = noSession || (!firstSession && error instanceof VodozemacBoundaryError && error.code === 'INVALID_CIPHERTEXT');
                // K3-307: a fresh pre-key session from this contact, while one is allowed, signed by the same checked
                // identity key, takes the place of the broken one. A different key goes to the identity-change check.
                const start = isPreKeyWire(wireText);
                const adoption = undecryptable && priorSessionId && start ? await this.adoptNewSession(senderAddress, wireText, (plaintext) => {
                    onCurrent = false;
                    return buildAcceptanceUpdates(unframeFirstMessage(plaintext).slice().buffer as ArrayBuffer);
                }, () => sessionStart) : 'refused';
                if (adoption === 'accepted') {
                    await this.testOnlyRecordInboundStage('persisted', senderFingerprint);
                    try { await acceptedPlan?.afterCommit?.(); } catch { /* history reloads */ }
                    heldOutboxClientIds.forEach((clientId) => this.deliveryObserver?.(clientId, 'held'));
                    this.lastInboundFailureCategory = undefined;
                    return true;
                }
                // Independent check finding 3: a pre-key message never opens a window for itself (only a broken
                // message on the established session does), so a fresh session can never authorise its own replacement.
                // K3-304: refused only for want of a request, it is a reason to ask.
                if (undecryptable && !start) await this.requestRepairAfterUndecryptable();
                if (undecryptable && start) await this.requestRepairAfterRefusal(wireText, adoption === 'not-allowed');
                if (undecryptable && await this.quarantineUndecryptable(m1, seenBytes, seen, legacyDigest, m1ReplayState, noSession)) {
                    this.lastInboundFailureCategory = 'quarantined-undecryptable';
                    throw new PermanentInboundRejection('authenticated-invalid', 'An undecryptable message was replaced by a visible marker.');
                }
                this.lastInboundFailureCategory ??= 'persistence-failure';
                throw error;
            }
            await this.afterSessionCommit();
            try { await afterCommitRouteRepair?.(); } catch { /* Durable message/session acceptance can recover route metadata on reconnect. */ }
            try { await acceptedPlan?.afterCommit?.(); } catch { /* Durable acceptance is already complete; UI projection reloads stored history. */ }
            heldOutboxClientIds.forEach((clientId) => this.deliveryObserver?.(clientId, 'held'));
            await this.testOnlyRecordInboundStage('persisted', senderFingerprint);
            if (authenticatedRawEventId) testOnlyMessageFlow(authenticatedRawEventId, this.roomId, 'recipient-durable-commit', { ...(relayId ? { relayId } : {}), state: 'accepted' });
            await this.testOnlyRecordInboundStage('acknowledged', senderFingerprint);
            if (authenticatedRawEventId && relayId) testOnlyMessageFlow(authenticatedRawEventId, this.roomId, 'recipient-acceptance-returned', { relayId, state: 'acknowledged-after-commit' });
            this.lastInboundFailureCategory = undefined;
            return true;
        } catch (error) {
            if (this.lastInboundFailureCategory) await this.testOnlyRecordInboundStage('parsed', senderFingerprint, this.lastInboundFailureCategory);
            throw error;
        }
    }

    /** K3-308: tries this room's kept sessions, newest first; true when one opened and committed the message. */
    private async openWithArchivedSession(envelope: EncryptedEnvelope, buildUpdates: (plaintext: ArrayBuffer) => Promise<readonly SecureRecordUpdate[]>, isAnswer: () => boolean): Promise<boolean> {
        if (!this.roomId) return false;
        const roomId = this.roomId;
        return this.againOnConflict(async () => {
            const archiveBytes = await this.storage.read(SESSION_ARCHIVE_RECORD, roomId);
            const archive = readableArchive(readSessionArchive(archiveBytes), Date.now());
            for (const kept of archive) {
                let session: Uint8Array;
                try { session = fromBase64Url(kept.session); } catch { continue; }
                if (await this.runtime.openKeptAndCommit(roomId, envelope, session, async (plaintext, opened) => {
                    const accepted = await buildUpdates(plaintext);
                    return this.placedUpdates(accepted, opened, archiveBytes, (places, current, next, checked, now) =>
                        placeKeptSession({ ...places, archive }, kept, current, next, isAnswer(), checked, now));
                })) return true;
            }
            return false;
        });
    }

    /** Another tab or a send stored something first: the same work again on what is stored now. */
    private async againOnConflict<T>(work: () => Promise<T>): Promise<T> {
        for (let attempt = 0; ; attempt += 1) {
            try { return await work(); } catch (error) { if (!(error instanceof OpenedSessionConflict) || attempt >= 3) throw error; }
        }
    }

    /**
     * K3-304: puts an opened session in its place, in the commit of its message: the repair state, the kept sessions and the
     * route. The contact is read again here and its record is part of the commit, so a check that was taken back meanwhile counts.
     */
    private async placedUpdates(accepted: readonly SecureRecordUpdate[], opened: { sessionId: string; bytes: ArrayBuffer; current?: ArrayBuffer }, archiveBytes: ArrayBuffer | undefined,
        place: (places: SessionPlaces, current: string | undefined, next: string, checked: boolean, now: number) => PlacedSession): Promise<{ updates: SecureRecordUpdate[]; current: boolean }> {
        const roomId = this.roomId!, now = Date.now();
        const stateBytes = await this.storage.read(SESSION_REPAIR_RECORD, roomId);
        const contact = await this.checkedContactGuard();
        const text = (bytes: ArrayBuffer) => toBase64Url(new Uint8Array(bytes));
        const state = settledState(parseRepairState(stateBytes), now);
        const placed = place({ state, archive: readSessionArchive(archiveBytes) },
            opened.current && text(opened.current), text(opened.bytes), contact !== undefined, now);
        const updates: SecureRecordUpdate[] = [
            { recordType: SESSION_ARCHIVE_RECORD, recordId: roomId, expected: archiveBytes, next: asBytes(placed.archive) },
            ...(placed.state === state ? [] : [{ recordType: SESSION_REPAIR_RECORD, recordId: roomId, expected: stateBytes, next: encodeRepairState(placed.state) }]),
            ...(contact ? [contact] : []),
        ];
        if (!placed.current) return { updates: [...accepted, ...updates], current: false };
        const auditBytes = await this.storage.read(SESSION_AUDIT_RECORD, roomId);
        this.sessionPlaced = true;
        return { current: true, updates: [...accepted.filter((item) => item.recordType !== 'conversation-protocol' && item.recordType !== SESSION_AUDIT_RECORD), ...updates,
            await this.modes.prepareWrite(roomId, { sessionId: opened.sessionId, remoteAddress: this.remoteAddress }),
            { recordType: SESSION_AUDIT_RECORD, recordId: roomId, expected: auditBytes,
                next: asBytes({ version: 1, classification: 'active-established', direction: 'inbound', origin: 'first-message' } satisfies SessionAudit) }] };
    }

    /** The stored contact when it is checked and unchanged, as a record a commit leaves as it is but depends on. */
    private async checkedContactGuard(): Promise<SecureRecordUpdate | undefined> {
        const bytes = this.remoteAddress ? await this.storage.read('contact-identity', this.remoteAddress) : undefined;
        if (!bytes || !repairEligible(JSON.parse(decoder.decode(bytes)) as StoredContactIdentity)) return undefined;
        return { recordType: 'contact-identity', recordId: this.remoteAddress!, expected: bytes, next: bytes.slice(0) };
    }

    /** K3-304: what a message on the current session says about the trouble, in the commit of that message. Nothing most of the time. */
    private async openedOnCurrentUpdates(answer: boolean, existed: boolean): Promise<SecureRecordUpdate[]> {
        const expected = await this.storage.read(SESSION_REPAIR_RECORD, this.roomId!);
        if (!expected && !answer) return [];
        const now = Date.now(), state = settledState(parseRepairState(expected), now), next = placeOnCurrent(state, answer, existed, now);
        if (next === state) return [];
        this.repairStateMoved = true;
        return [{ recordType: SESSION_REPAIR_RECORD, recordId: this.roomId!, expected, next: encodeRepairState(next) }];
    }

    /** Set while a commit is prepared, used after it: the current session was replaced; the note of the chat may be over. */
    private sessionPlaced = false;
    private repairStateMoved = false;
    private async afterSessionCommit(): Promise<void> {
        const placed = this.sessionPlaced, moved = this.repairStateMoved;
        this.sessionPlaced = false; this.repairStateMoved = false;
        if (placed) this.sessionRepairObserver?.(SESSION_RENEWED_NOTE);
        if (placed || moved) await this.showRepairNotice().catch(() => undefined);
    }

    private sessionRepairObserver?: (note: string) => void;
    /** K3-307: a quiet note for the chat ("Secure session renewed"). Never a change of the contact's checked state. */
    public onSessionRepaired(observer: (note: string) => void): void { this.sessionRepairObserver = observer; }

    /**
     * K3-307 receiver: decides and, when allowed, commits the fresh session in one compare-and-swap. The current session is
     * kept (ADR 0010 "Requester side"): messages the contact still sends on it, for example when both sides asked at once,
     * keep opening. `not-allowed`: refused only because no window or request is open.
     */
    private async adoptNewSession(senderAddress: string, wireText: string, buildUpdates: (plaintext: ArrayBuffer) => Promise<readonly SecureRecordUpdate[]>,
        isAnswer: () => boolean): Promise<'accepted' | 'refused' | 'not-allowed'> {
        if (!this.roomId) return 'refused';
        const roomId = this.roomId;
        const allowed = async (fingerprint?: string) => {
            const contact = await this.getContact();
            return decideRepair(parseRepairState(await this.storage.read(SESSION_REPAIR_RECORD, roomId)), contact, fingerprint ?? contact?.identityId ?? '', Date.now());
        };
        const before = await allowed();
        if (before !== 'accept' && before !== 'rate-limited') return before === 'no-window' ? 'not-allowed' : 'refused';
        const peer = await this.fetchPinnedPeerBundle(senderAddress);
        const decision = await allowed(await fingerprintVodozemacIdentity(peer.identity));
        if (decision === 'different-key') {
            this.lastInboundFailureCategory = 'sender-identity-mismatch';
            throw new PermanentInboundRejection('identity-changed');
        }
        // Independent check finding 7: a pre-key that does not establish (e.g. not from the pinned key, which vodozemac
        // refuses) is counted like any undecryptable message, so it cannot block the room for the whole window.
        const opened = await this.againOnConflict(async () => this.runtime.openNewAndCommit(roomId, peer.identity.curve25519, wireText, async (plaintext, session) => {
            const accepted = await buildUpdates(plaintext);
            return this.placedUpdates(accepted, session, await this.storage.read(SESSION_ARCHIVE_RECORD, roomId), (places, current, next, checked, now) => {
                // Again inside the commit: the contact and the permission may have changed during the network read.
                const still = checked ? decideRepair(places.state, { verification: 'verified', changeStatus: 'unchanged', identityId: 'checked' }, 'checked', now) : 'not-eligible';
                if (still !== 'accept' && still !== 'rate-limited') throw new Error('The new session is no longer allowed.');
                return placeNewSession(places, current, next, isAnswer(), now);
            });
        }));
        if (opened) await this.afterSessionCommit();
        return opened ? 'accepted' : 'refused';
    }

    /** K3-308: tells the chat when a repair cannot be asked for (the contact's app is too old), and when that is over. */
    public onSessionRepairNotice(observer: (notice: SessionRepairNotice | undefined) => void): void { this.repairNoticeObserver = observer; }

    /** K3-308: local history for the re-send set. Without it nothing is re-sent. Set it before `connect`. */
    public setResendSource(source: ResendSource): void { this.resendSource = source; }

    /**
     * Applies one change to the repair record. Undefined from `change` stores nothing. Under the receive lock, because an
     * accepted message may change the same record in its own commit.
     */
    private changeRepairState(change: (state: SessionRepairState) => SessionRepairState | undefined): Promise<boolean> {
        return this.receiveMutex.runExclusive(() => this.changeRepairStateLocked(change));
    }

    /** The caller holds the receive lock. Again on a conflict with another tab. */
    private async changeRepairStateLocked(change: (state: SessionRepairState) => SessionRepairState | undefined): Promise<boolean> {
        if (!this.roomId || !this.storage.compareAndSwapRecords) return false;
        for (let attempt = 0; attempt < 4; attempt += 1) {
            const expected = await this.storage.read(SESSION_REPAIR_RECORD, this.roomId);
            const stored = parseRepairState(expected);
            const next = change(settledState(stored, Date.now()));
            if (!next) return false;
            if (next === stored) return true;
            if (await this.storage.compareAndSwapRecords([{ recordType: SESSION_REPAIR_RECORD, recordId: this.roomId, expected, next: encodeRepairState(next) }])) return true;
        }
        return false;
    }

    /** K3-307 receiver: opens the 5-minute window before the next message is read, then asks the contact for a fresh session (content-free, rate-limited). */
    private async requestRepairAfterUndecryptable(): Promise<void> {
        try {
            const contact = await this.getContact();
            const stored = await this.changeRepairStateLocked((state) => {
                const { next } = onUndecryptable(state, contact, Date.now());
                return next === state ? undefined : sessionRepairRollout.sendRequests ? next : withoutPendingRequest(next);
            });
            if (stored) void this.sendPendingRepairRequest();
        } catch { /* best effort: the undecryptable marker still tells the person what happened */ }
    }

    /**
     * K3-304: a session start was refused only because this device had not asked. The contact writes on a session this device
     * does not have, so it asks now. One that was allowed but did not open only ends the long wait after a request (`notAllowed`
     * false). Not for a start that does not name the checked key: anybody could make such a one.
     */
    private async requestRepairAfterRefusal(wireText: string, notAllowed: boolean): Promise<void> {
        try {
            const contact = await this.getContact();
            if (!sessionRepairRollout.sendRequests || !repairEligible(contact)) return;
            const pinned = JSON.parse(decoder.decode(fromBase64Url(contact.publicKey))) as { curve25519?: unknown };
            if (typeof pinned.curve25519 !== 'string' || senderKeyOfPreKeyWire(wireText) !== pinned.curve25519) return;
            if (await this.changeRepairStateLocked((state) => {
                if (notAllowed) return afterRefusal(state, Date.now());
                const next = afterOtherSession(state, Date.now());
                return next === state ? undefined : next;
            })) void this.sendPendingRepairRequest();
        } catch { /* best effort, as above */ }
    }

    /**
     * ADR 0010 sender states. `present`: the contact advertises signed repair requests. `absent`: it joined without the
     * hint. `unknown`: it has not joined since this chat opened. The relay shows the hint only to a client that
     * advertises it too, so without honouring nothing can be said.
     */
    private peerRepairFeature(): 'unknown' | 'absent' | 'present' {
        const transport = this.transport.activeTransport();
        if (!sessionRepairRollout.honourRequests || !transport?.peerSupportsFeature) return 'unknown';
        if (mayWriteSessionStart((feature) => transport.peerSupportsFeature!(feature))) return 'present';
        try { return transport.peerSupportsFeature(ROOM_MESSAGE_V1_FEATURE) ? 'absent' : 'unknown'; } catch { return 'unknown'; }
    }

    /** What the chat says about a repair that is wanted: nothing, the contact's app is too old, or (K3-304) a new invitation is needed. */
    private async showRepairNotice(): Promise<void> {
        if (!this.roomId) return;
        const contact = await this.getContact(), now = Date.now();
        const state = currentTrouble(settledState(parseRepairState(await this.storage.read(SESSION_REPAIR_RECORD, this.roomId)), now), now);
        this.repairNoticeObserver?.(!repairEligible(contact) || state.pendingSince === undefined ? undefined
            : gaveUp(state, now) ? 'needs-invitation' : this.peerRepairFeature() === 'absent' ? 'peer-needs-update' : undefined);
    }

    /** The relay clearly did not hand the last request over: when the contact joins, the next one needs no pause. Memory only. */
    private lastRequestRefused = false;

    /**
     * K3-308 requester (ADR 0010): sends the wanted request, signed with this device's identity key, once the contact is
     * known to understand it. Counted, armed and, for the first one, the start of the 7 days (K3-304), in one commit before
     * it leaves; a clear no from the relay takes the last two back. It stays wanted until the contact answers and is tried
     * again when the contact next joins, inside the hourly limit and not twice in 5 minutes. One that was handed
     * over is repeated only after a new failure, or once a day.
     */
    private sendPendingRepairRequest(contactJoined = false): Promise<void> {
        return this.repairRequestMutex.runExclusive(async () => {
            if (!sessionRepairRollout.sendRequests || !this.roomId || !this.localAddress || !this.remoteAddress || !this.localIdentityId) return;
            await this.changeRepairState((state) => state); // a time from the future is stored as now
            await this.showRepairNotice();
            const contact = await this.getContact();
            const state = parseRepairState(await this.storage.read(SESSION_REPAIR_RECORD, this.roomId));
            if (!repairEligible(contact) || !repairWanted(state, Date.now())) return;
            const transport = this.transport.activeTransport(), noPause = contactJoined && this.lastRequestRefused;
            if (this.peerRepairFeature() !== 'present' || !transport?.requestSessionRepair || !mayAsk(state, Date.now(), noPause)) { this.askAgainWhenPeerJoins(); return; }
            await this.assertCurrentDeviceTrust();
            const now = Date.now();
            const request = await this.signedRepairRequest(now);
            let asked: StoredRequest | undefined;
            const stored = await this.changeRepairState((current) => {
                const next = beginRepairRequest(current, contact, now, noPause);
                asked = next && { askedAt: now, armedUntil: next.armedUntil!, armedBefore: current.armedUntil };
                return next;
            });
            if (stored) {
                // The pause runs while this request is on its way; only a clear no ends it.
                this.lastRequestRefused = false;
                const handedOver = await transport.requestSessionRepair(undefined, request);
                if (handedOver === false) {
                    this.lastRequestRefused = true;
                    await this.changeRepairState((current) => withdrawRequest(current, asked!, Date.now()));
                } else if (handedOver) await this.changeRepairState((current) => afterHandedOver(current, now));
            }
            this.askAgainWhenPeerJoins();
        }).catch(() => undefined);
    }

    private askAgainWhenPeerJoins(): void {
        this.repairPeerWait?.cancel();
        const wait = this.transport.activeTransport()?.waitForPeerJoin?.(REPAIR_ANSWER_WAIT_MS);
        this.repairPeerWait = wait;
        void wait?.promise.then((joined) => { if (joined && this.repairPeerWait === wait) void this.sendPendingRepairRequest(true); });
    }

    private async signedRepairRequest(now: number): Promise<{ canonicalUnsignedJson: string; signature: string }> {
        const canonicalUnsignedJson = canonicalRepairRequest({ roomId: this.roomId!, requesterRoutingId: this.localAddress!, targetRoutingId: this.remoteAddress!,
            requesterIdentityReference: this.localIdentityId!, nonce: toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(16))),
            createdAt: now, expiresAt: now + REPAIR_REQUEST_MAX_LIFETIME_MS });
        return { canonicalUnsignedJson, signature: canonicalSignatureEncoding(await this.runtime.signControlEvent(encoder.encode(canonicalUnsignedJson))) };
    }

    /**
     * K3-308 sender side (ADR 0010 receiver rules 1-5): the contact asked for a fresh session with a request
     * signed by its identity key. Honoured only when the request is well formed and the contact checked and unchanged
     * (both before any network read), the published key still matches the pinned one (a changed key is never repaired),
     * the signature, room, devices and time window verify against that key, the nonce is new and the hourly limit
     * allows it. One compare-and-swap then archives the session for inbound, stores the nonce, counts the repair, replaces
     * the session with a fresh pre-key session and queues its content-free first message: all or nothing, and a repeat is
     * a no-op. The same commit marks the re-send set, which is then encrypted on the fresh session. When the first
     * message may not be written (sending off, peer hint missing, no free key) the session is only retired, as in
     * release N, and the next message starts the fresh one.
     */
    /** ADR 0010 rule 4: used repair-request nonces go once `now > expiresAt + 5 min`. Best effort; retried at the next connect. */
    private async pruneSessionRepairNonces(): Promise<void> {
        try {
            const listed = await this.storage.listRecordIds?.(SESSION_REPAIR_REPLAY_RECORD, 1000);
            if (!listed) return;
            const now = Date.now();
            for (const id of listed.recordIds) {
                const bytes = await this.storage.read(SESSION_REPAIR_REPLAY_RECORD, id);
                const expiresAt = bytes ? Number(decoder.decode(bytes)) : Number.NaN;
                if (!Number.isSafeInteger(expiresAt) || now > expiresAt + REPAIR_NONCE_GRACE_MS) await this.storage.delete(SESSION_REPAIR_REPLAY_RECORD, id);
            }
        } catch { /* retried at the next connect */ }
    }

    /**
     * Test builds only (owner rows 2-6, K3-308): send a signed request for a fresh session to the contact without an
     * undecryptable message. Always false in production builds or without the test diagnostics flag.
     * Modes for rows 3 and 4: `bad-signature` (a real request whose signature is changed in one byte), `unsigned` (no
     * signed request at all) and `repeat-last` (the last valid request again, byte for byte). Only `valid` opens the
     * requester's window.
     */
    public async testOnlyRequestSignedSessionRepair(options?: { mode?: TestOnlyRepairMode }): Promise<boolean> {
        if (!testDiagnosticsEnabled() || !this.roomId || !this.localAddress || !this.remoteAddress || !this.localIdentityId || !this.storage.compareAndSwapRecords) return false;
        const mode = options?.mode ?? 'valid';
        if (!TEST_ONLY_REPAIR_MODES.includes(mode)) return false;
        const send = async (request?: { canonicalUnsignedJson: string; signature: string }) =>
            await this.transport.activeTransport()?.requestSessionRepair?.(undefined, request) ?? false;
        if (mode === 'unsigned') return send(undefined);
        if (mode === 'repeat-last') return this.testOnlyLastRepairRequest ? send({ ...this.testOnlyLastRepairRequest }) : false;
        const now = Date.now();
        const request = await this.signedRepairRequest(now).catch(() => undefined);
        if (!request) return false;
        if (mode === 'bad-signature') {
            const signature = Uint8Array.from(fromBase64Url(request.signature));
            signature[0] ^= 0x01; // still 64 bytes, never a valid signature of this text
            return send({ ...request, signature: toBase64Url(signature) });
        }
        // Requester side (ADR 0010): arm first, so the contact's fresh pre-key session is accepted. No hourly limit here, so
        // owner row 5 can send a fourth request.
        if (!repairEligible(await this.getContact())) return false;
        if (!await this.changeRepairState((state) => ({ ...state, windowOpenedAt: now, armedUntil: now + REPAIR_ANSWER_WAIT_MS }))) return false;
        this.testOnlyLastRepairRequest = request;
        return send({ ...request });
    }

    public async honourSessionRepairRequest(authenticatedRequest?: unknown): Promise<boolean> {
        if (!this.roomId || !this.remoteAddress || !this.localAddress || !this.capability || !this.storage.compareAndSwapRecords) return false;
        const text = authenticatedRequest && typeof authenticatedRequest === 'object' ? (authenticatedRequest as Record<string, unknown>).canonicalUnsignedJson : undefined;
        const parsed = typeof text === 'string' ? parseRepairRequest(text) : undefined;
        if (!parsed) return false;
        // Check LOW: under the receive lock too (receive -> delivery, the same order as every receive), so a message being
        // opened on the session never races its retirement; the compare-and-swap below stays the last line.
        const honoured = await this.receiveMutex.runExclusive(() => this.deliveryMutex.runExclusive(async () => {
            const contact = await this.getContact();
            if (!repairEligible(contact) || this.sessionHealth !== 'healthy' || !this.runtime.activeSessionId) return false;
            // Read-only refusals before any network read (the compare-and-swap below checks again): replay, hourly limit.
            if (await this.storage.read(SESSION_REPAIR_REPLAY_RECORD, parsed.nonce)) return false;
            const known = parseRepairState(await this.storage.read(SESSION_REPAIR_RECORD, this.roomId!));
            if (!mayHonourRequest(known, contact, Date.now())) return false;
            // Check LOW: what needs no key is refused before the network read (the verifier checks it all again), and the
            // pinned-key read itself is capped per chat, so a stream of forged requests cannot drive fetches.
            const early = Date.now(), lifetime = parsed.expiresAt - parsed.createdAt;
            if (parsed.roomId !== this.roomId || parsed.targetRoutingId !== this.localAddress || parsed.requesterRoutingId !== this.remoteAddress ||
                parsed.requesterIdentityReference !== contact.identityId || lifetime < 0 || lifetime > REPAIR_REQUEST_MAX_LIFETIME_MS ||
                early < parsed.createdAt - REPAIR_REQUEST_CLOCK_SKEW_MS || early > parsed.expiresAt + REPAIR_REQUEST_CLOCK_SKEW_MS) return false;
            this.repairKeyReads = this.repairKeyReads.filter((at) => at <= early && early - at < 60 * 60_000);
            if (this.repairKeyReads.length >= PINNED_KEY_READS_PER_HOUR) return false;
            this.repairKeyReads.push(early);
            await this.assertCurrentDeviceTrust();
            const bundle = validateVodozemacPublicBundle(await fetchVodozemacBundle(this.roomId!, this.capability!, this.remoteAddress!));
            if (await fingerprintVodozemacIdentity(bundle.identity) !== contact.identityId) return false; // a changed key is never repaired automatically
            const verdict = await verifyRepairRequest(authenticatedRequest, { roomId: this.roomId!, localRoutingId: this.localAddress!,
                contactRoutingId: this.remoteAddress!, contactIdentityReference: contact.identityId!, contactEd25519: bundle.identity.ed25519,
                contactCheckedAndUnchanged: true }, Date.now());
            if (!verdict.accepted) return false;
            if (await this.storage.read(SESSION_REPAIR_REPLAY_RECORD, verdict.nonce)) return false;
            const replaced = { verdict, contact, resend: await this.readResendHistory() };
            const started = await this.startRenewedSession(replaced, bundle);
            if (started === 'refused' || (started === 'not-written' && !await this.retireSessionForRepair(replaced))) return false;
            try { await this.encryptResendSet(replaced.resend); } catch { /* marked in the outbox; the next retry goes on */ }
            this.sessionRepairObserver?.(SESSION_RENEWED_NOTE);
            await this.showRepairNotice().catch(() => undefined);
            return true;
        }));
        if (honoured && sessionRepairRollout.sendRequests) void this.retryPending().catch(() => undefined);
        return honoured;
    }

    /** The records every honoured request changes, whichever way the session is replaced. The contact's record is part of the commit (K3-304). Undefined: no longer allowed. */
    private async honourUpdates(honour: HonouredRequest, sessionBytes: ArrayBuffer, how: 'fresh' | 'continues' | 'dropped', start?: PendingEnvelope): Promise<{ updates: SecureRecordUpdate[]; settled: () => void } | undefined> {
        const roomId = this.roomId!, now = Date.now();
        const stateBytes = await this.storage.read(SESSION_REPAIR_RECORD, roomId);
        const state = settledState(parseRepairState(stateBytes), now);
        const contact = await this.checkedContactGuard();
        if (!contact || !mayHonourRequest(state, honour.contact, now) || await this.storage.read(SESSION_REPAIR_REPLAY_RECORD, honour.verdict.nonce)) return undefined;
        const archiveBytes = await this.storage.read(SESSION_ARCHIVE_RECORD, roomId);
        const outbox = await this.prepareResendOutbox(honour, now, start);
        const placed = placeHonoured({ state, archive: readSessionArchive(archiveBytes) }, toBase64Url(new Uint8Array(sessionBytes)), how, now);
        return { settled: outbox.settled, updates: [
            { recordType: SESSION_REPAIR_RECORD, recordId: roomId, expected: stateBytes, next: encodeRepairState(placed.state) },
            contact,
            // Absent before (CAS): a used nonce can never be honoured twice, even by two tabs at once.
            { recordType: SESSION_REPAIR_REPLAY_RECORD, recordId: honour.verdict.nonce, expected: undefined, next: asBytes(honour.verdict.expiresAt) },
            { recordType: SESSION_ARCHIVE_RECORD, recordId: roomId, expected: archiveBytes, next: asBytes(placed.archive) },
            ...outbox.updates,
        ] };
    }

    /**
     * N+1: the fresh session and its content-free first message, in the same commit as the honoured request. When the
     * current session was itself made by an answer moments ago (both sides asked at once), the answer goes out on that one.
     */
    private async startRenewedSession(honour: HonouredRequest, bundle: ReturnType<typeof validateVodozemacPublicBundle>): Promise<'started' | 'not-written' | 'refused'> {
        const transport = this.transport.activeTransport();
        if (!sessionRepairRollout.sendRequests || !transport?.peerSupportsFeature || !mayWriteSessionStart((feature) => transport.peerSupportsFeature!(feature))) return 'not-written';
        const roomId = this.roomId!;
        if ((await this.readPending()).filter((item) => item.sessionStartedAt === undefined).length >= MAX_PENDING) return 'not-written';
        const continues = currentJustAnswered(parseRepairState(await this.storage.read(SESSION_REPAIR_RECORD, roomId)), Date.now());
        let setup: Omit<OutboundSessionInitialization, 'conversationId'> | undefined;
        try { if (!continues) setup = await this.claimOutboundKeys(bundle); } catch { return 'not-written'; }
        const priorSessionId = this.runtime.activeSessionId;
        const sessionBytes = await this.storage.read('vodozemac-session', roomId);
        if (!priorSessionId || !sessionBytes) return 'refused';
        const plaintext = encodeRoomMessageV1({ roomId, senderIdentityReference: this.localIdentityId!, recipientIdentityReference: honour.contact.identityId,
            eventId: crypto.randomUUID(), kind: 'session-start', payload: new Uint8Array(0) });
        let settled: (() => void) | undefined;
        if (setup) this.runtime.retireActiveSession();
        try {
            await this.runtime.encryptAndCommitOutbound('message', plaintext.slice().buffer as ArrayBuffer, async (envelope, sessionId) => {
                const prepared = await this.honourUpdates(honour, sessionBytes, setup ? 'fresh' : 'continues', { envelope, senderOrigin: SENDER_ORIGIN, roomMessageVersion: 1,
                    recipientIdentityReference: honour.contact.identityId, sessionStartedAt: Date.now() });
                if (!prepared) throw new Error('The repair request can no longer be honoured.');
                settled = prepared.settled;
                if (!setup) return prepared.updates;
                const auditBytes = await this.storage.read(SESSION_AUDIT_RECORD, roomId);
                return [...prepared.updates, await this.modes.prepareWrite(roomId, { sessionId, remoteAddress: this.remoteAddress }),
                    { recordType: SESSION_AUDIT_RECORD, recordId: roomId, expected: auditBytes,
                        next: asBytes({ version: 1, classification: 'active-established', direction: 'outbound', origin: 'first-message' } satisfies SessionAudit) }];
            }, setup && { conversationId: roomId, ...setup, replacesStoredSession: sessionBytes });
        } catch {
            try { if (setup) await this.runtime.restoreSession(roomId, priorSessionId); } catch { /* the next open restores it */ }
            return 'refused';
        } finally { plaintext.fill(0); }
        settled?.();
        return 'started';
    }

    /** Release N behaviour: archive and retire the session; the next message starts the fresh one. */
    private async retireSessionForRepair(honour: HonouredRequest): Promise<boolean> {
        const roomId = this.roomId!;
        const modeBytes = await this.storage.read('conversation-protocol', roomId);
        const sessionBytes = await this.storage.read('vodozemac-session', roomId);
        if (!modeBytes || !sessionBytes) return false;
        const mode = JSON.parse(decoder.decode(modeBytes)) as Record<string, unknown>;
        if (typeof mode.sessionId !== 'string' || mode.sessionId !== this.runtime.activeSessionId) return false;
        const nextMode = { ...mode };
        delete nextMode.sessionId;
        const prepared = await this.honourUpdates(honour, sessionBytes, 'dropped');
        if (!prepared) return false;
        const auditBytes = await this.storage.read(SESSION_AUDIT_RECORD, roomId);
        const changed = await this.storage.compareAndSwapRecords!([
            { recordType: 'conversation-protocol', recordId: roomId, expected: modeBytes, next: asBytes(nextMode) },
            { recordType: SESSION_AUDIT_RECORD, recordId: roomId, expected: auditBytes,
                next: asBytes({ version: 1, classification: 'retired-for-repair', direction: 'outbound', origin: 'join' } satisfies SessionAudit) },
            ...prepared.updates,
            // Unchanged, but covered: a receive that moved the ratchet meanwhile makes this fail, so the archive is never stale.
            { recordType: 'vodozemac-session', recordId: roomId, expected: sessionBytes, next: sessionBytes },
        ]);
        if (!changed) return false;
        this.runtime.retireActiveSession();
        await this.cleanupRetiredSession(roomId);
        prepared.settled();
        return true;
    }

    /** Local history by message id, or undefined when it cannot be read: then nothing is re-sent. */
    private async readResendHistory(): Promise<ReadonlyMap<string, ResendableMessage> | undefined> {
        try { return this.resendSource && new Map((await this.resendSource.history()).map((item) => [item.clientId, item])); } catch { return undefined; }
    }

    /**
     * ADR 0010 re-send set: the outbox holds exactly the messages without a receipt (failed, waiting or sent). Those still
     * in local history, newest 50 and at most 7 days old, are marked to be encrypted again. The retired session's
     * ciphertext is never submitted again: an older one the relay already took stays "sent", one still waiting becomes
     * "not delivered".
     */
    private async prepareResendOutbox(honour: HonouredRequest, now: number, start?: PendingEnvelope): Promise<{ updates: SecureRecordUpdate[]; settled: () => void }> {
        const unchanged = { updates: [], settled: () => undefined };
        if (!sessionRepairRollout.sendRequests) return unchanged;
        const expected = await this.storage.read(OUTBOX_RECORD, this.roomId!);
        const pending = parseList<PendingEnvelope>(expected).filter((item) => item.sessionStartedAt === undefined);
        const expired: string[] = [];
        let dropped = false;
        let next = pending;
        if (honour.resend) {
            const history = honour.resend;
            const belongs = (item: PendingEnvelope) => !item.heldNotSentSecurely && item.roomMessageVersion === 1 && (!item.clientId || EVENT_ID.test(item.clientId)) && item.recipientIdentityReference === honour.contact.identityId;
            const newest = new Set(pending.flatMap((item) => {
                const message = belongs(item) && item.clientId ? history.get(item.clientId) : undefined;
                return message && now - message.sentAt <= RESEND_MAX_AGE_MS && !fileReferenceExpired(message.text, now) ? [message] : [];
            }).sort((left, right) => right.sentAt - left.sentAt).slice(0, RESEND_MAX_MESSAGES).map((message) => message.clientId));
            next = pending.flatMap((item): PendingEnvelope[] => {
                if (!belongs(item)) return [item];
                if (!item.clientId || !history.has(item.clientId)) { dropped = true; return []; }
                if (newest.has(item.clientId)) {
                    const { relayId: _relayId, sentAt: _sentAt, storedResends: _resends, terminallyRejected: _rejected, ...kept } = item;
                    return [{ ...kept, encryptAgain: true }];
                }
                if (item.terminallyRejected) return [item];
                if (item.relayId) return [{ ...item, storedResends: STORED_RESEND_DELAYS_MS.length }];
                expired.push(item.clientId);
                return [{ ...item, terminallyRejected: true }];
            });
        }
        const queue = start ? [start, ...next] : next;
        if (queue.length > MAX_PENDING) throw new Error('Too many messages are waiting to send.');
        return {
            updates: [{ recordType: OUTBOX_RECORD, recordId: this.roomId!, expected, next: asBytes(queue) }],
            settled: () => {
                expired.forEach((clientId) => this.deliveryObserver?.(clientId, 'rejected'));
                if (dropped) try { this.resendSource?.onDropped?.(); } catch { /* shared again at the next open */ }
            },
        };
    }

    /**
     * Encrypts the marked messages on the current session, oldest first, from local history and with their original frame
     * id: the frame bytes are identical, so a contact that already has one drops the copy. The caller holds deliveryMutex.
     */
    private async encryptResendSet(knownHistory?: ReadonlyMap<string, ResendableMessage>): Promise<void> {
        if (this.sessionHealth !== 'healthy') return;
        const marked = (await this.readPending()).filter((item) => item.encryptAgain && item.clientId);
        if (marked.length === 0) return;
        const history = knownHistory ?? await this.readResendHistory();
        const contact = await this.getContact();
        if (!history || !repairEligible(contact)) return;
        await this.assertCurrentDeviceTrust();
        for (const item of marked) {
            const message = history.get(item.clientId!);
            if (item.recipientIdentityReference !== contact.identityId) continue;
            if (!message) { await this.replaceOutboxItem(item.clientId!, undefined); continue; }
            const sessionSetup = await this.prepareOutboundSession();
            const plaintext = encodeRoomMessageV1({ roomId: this.roomId!, senderIdentityReference: this.localIdentityId!, recipientIdentityReference: contact.identityId!,
                eventId: item.clientId!, kind: message.text.startsWith('k3ncrypt-file-') ? 'attachment-reference' : 'text', payload: encoder.encode(message.text) });
            try {
                await this.runtime.encryptAndCommitOutbound('message', plaintext.slice().buffer as ArrayBuffer, async (envelope, sessionId) => {
                    const { encryptAgain: _marked, ...fresh } = item;
                    const updates = [await this.outboxItemUpdate(item.clientId!, { ...fresh, envelope })];
                    if (sessionSetup) {
                        const auditBytes = await this.storage.read(SESSION_AUDIT_RECORD, this.roomId!);
                        updates.push(await this.modes.prepareWrite(this.roomId!, { sessionId, remoteAddress: this.remoteAddress }),
                            { recordType: SESSION_AUDIT_RECORD, recordId: this.roomId!, expected: auditBytes,
                                next: asBytes({ version: 1, classification: 'active-established', direction: 'outbound', origin: 'first-message' } satisfies SessionAudit) });
                    }
                    return updates;
                }, sessionSetup ? { conversationId: this.roomId!, ...sessionSetup } : undefined);
            } finally { plaintext.fill(0); }
        }
    }

    private async outboxItemUpdate(clientId: string, replacement: PendingEnvelope | undefined): Promise<SecureRecordUpdate> {
        const expected = await this.storage.read(OUTBOX_RECORD, this.roomId!);
        const next = parseList<PendingEnvelope>(expected).flatMap((item) => item.clientId !== clientId ? [item] : replacement ? [replacement] : []);
        return { recordType: OUTBOX_RECORD, recordId: this.roomId!, expected, next: asBytes(next) };
    }

    private async replaceOutboxItem(clientId: string, replacement: PendingEnvelope | undefined): Promise<void> {
        await this.storage.compareAndSwapRecords?.([await this.outboxItemUpdate(clientId, replacement)]);
    }

    /**
     * A ciphertext the established session cannot open never becomes openable; holding it as retryable blocks every later
     * message in the room. After UNDECRYPTABLE_ATTEMPTS it is replaced by a visible marker, committed with its replay
     * markers so it can never be counted twice. The session is untouched (the failed decrypt was not committed).
     */
    private async quarantineUndecryptable(m1: string, seenBytes: ArrayBuffer | undefined, seen: string[], legacyDigest: string,
        m1ReplayState: Parameters<typeof prepareReplayAppend>[2], atOnce = false): Promise<boolean> {
        if (!this.roomId || !this.onMessage || !this.storage.compareAndSwapRecords) return false;
        const failureBytes = await this.storage.read(INBOUND_FAILURE_RECORD, this.roomId);
        const failures = parseList<{ id: string; count: number }>(failureBytes).filter((entry) => entry && typeof entry.id === 'string');
        const count = atOnce ? UNDECRYPTABLE_ATTEMPTS : (failures.find((entry) => entry.id === m1)?.count ?? 0) + 1;
        const nextFailures = [...failures.filter((entry) => entry.id !== m1), ...(count < UNDECRYPTABLE_ATTEMPTS ? [{ id: m1, count }] : [])].slice(-32);
        const failureUpdate: SecureRecordUpdate = { recordType: INBOUND_FAILURE_RECORD, recordId: this.roomId, expected: failureBytes, next: asBytes(nextFailures) };
        if (count < UNDECRYPTABLE_ATTEMPTS) { await this.storage.compareAndSwapRecords([failureUpdate]); return false; }
        const plan = await this.onMessage(UNDECRYPTABLE_NOTICE, m1);
        if (!plan || !Array.isArray(plan.updates)) return false;
        const committed = await this.storage.compareAndSwapRecords([
            ...plan.updates,
            { recordType: SEEN_RECORD, recordId: this.roomId, expected: seenBytes, next: asBytes([...seen.slice(-(MAX_SEEN - 1)), legacyDigest]) },
            ...prepareReplayAppend(M1_SEEN_RECORD, this.roomId, m1ReplayState, [m1]),
            failureUpdate,
        ]);
        if (committed) { try { await plan.afterCommit?.(); } catch { /* History reloads from storage. */ } }
        return committed;
    }

    private async acceptJoinIntroduction(
        event: JoinIntroduction,
        senderAddress: string,
        identity: VodozemacPublicIdentity,
    ): Promise<InboundMessageAcceptancePlan> {
        if (!this.roomId || event.conversationId !== this.roomId || event.senderAddress !== senderAddress ||
            (this.remoteAddress !== undefined && this.remoteAddress !== senderAddress)) {
            throw new PermanentInboundRejection('authenticated-invalid');
        }
        const fingerprint = await fingerprintVodozemacIdentity(identity);
        if (event.identityCommitment !== fingerprint ||
            (this.remoteIdentityCommitment !== undefined && this.remoteIdentityCommitment !== fingerprint)) {
            throw new PermanentInboundRejection('identity-changed');
        }
        const signatureValid = await this.verifyJoinIntroductionSignature(event, identity.ed25519);
        if (!signatureValid) throw new PermanentInboundRejection('authenticated-invalid');

        const acceptedBytes = await this.storage.read(JOIN_INTRODUCTION_SEEN_RECORD, this.roomId);
        const updates: SecureRecordUpdate[] = [];
        if (acceptedBytes) {
            let accepted: unknown;
            try { accepted = JSON.parse(decoder.decode(acceptedBytes)); } catch { throw new Error('Saved join introduction replay state is invalid.'); }
            if (!accepted || typeof accepted !== 'object' || Array.isArray(accepted) ||
                Object.keys(accepted).sort().join(',') !== 'eventId,version' ||
                (accepted as { version?: unknown }).version !== 1 ||
                typeof (accepted as { eventId?: unknown }).eventId !== 'string') {
                throw new Error('Saved join introduction replay state is invalid.');
            }
            if ((accepted as { eventId: string }).eventId !== event.eventId) throw new PermanentInboundRejection('authenticated-invalid');
        } else {
            updates.push({
                recordType: JOIN_INTRODUCTION_SEEN_RECORD,
                recordId: this.roomId,
                expected: undefined,
                next: asBytes({ version: 1, eventId: event.eventId }),
            });
        }

        const routePlan = await this.prepareAuthenticatedRouteUpdates(senderAddress, identity, fingerprint);
        updates.push(...routePlan.updates);
        const auditBytes = await this.storage.read(SESSION_AUDIT_RECORD, this.roomId);
        updates.push({
            recordType: SESSION_AUDIT_RECORD,
            recordId: this.roomId,
            expected: auditBytes,
            next: asBytes({ version: 1, classification: 'active-established', direction: 'inbound', origin: 'join' } satisfies SessionAudit),
        });
        return {
            updates,
            afterCommit: routePlan.afterCommit,
        };
    }

    /** Prepare authenticated route/contact records for the same CAS as session and message acceptance. */
    private async prepareAuthenticatedRouteUpdates(
        senderAddress: string,
        identity: VodozemacPublicIdentity,
        fingerprint: string,
    ): Promise<InboundMessageAcceptancePlan> {
        if (!this.roomId) throw new Error('Authenticated sender cannot be associated with this conversation.');
        if (this.remoteIdentityCommitment && this.remoteIdentityCommitment !== fingerprint) {
            throw new Error('The authenticated sender identity does not match the saved invitation.');
        }
        const known = await this.registry.get(senderAddress);
        if (known && (known.identityId !== fingerprint || known.changeStatus !== 'unchanged')) {
            throw new PermanentInboundRejection('identity-changed');
        }
        const contactBytes = await this.storage.read('contact-identity', senderAddress);
        const updates: SecureRecordUpdate[] = [];
        if (!known) {
            const contact: StoredContactIdentity = {
                contactId: senderAddress,
                identityId: fingerprint,
                algorithm: 'Olm-Curve25519+Ed25519',
                publicKey: toBase64Url(encoder.encode(JSON.stringify(identity))),
                verification: 'unverified',
                changeStatus: 'unchanged',
            };
            updates.push({ recordType: 'contact-identity', recordId: senderAddress, expected: contactBytes, next: asBytes(contact) });
        }
        updates.push(await this.modes.prepareWrite(this.roomId, {
            sessionId: this.runtime.activeSessionId,
            remoteAddress: senderAddress,
        }));
        return {
            updates,
            afterCommit: async () => {
                this.remoteAddress = senderAddress;
                this.remoteIdentityCommitment ??= fingerprint;
                const persisted = await this.registry.get(senderAddress);
                if (persisted) await this.onContactChange?.(persisted);
            },
        };
    }

    private async verifyJoinIntroductionSignature(event: JoinIntroduction, publicKey: string): Promise<boolean> {
        try {
            const { signature, ...unsigned } = event;
            const keyBytes = fromBase64Url(publicKey);
            const signatureBytes = fromBase64Url(signature);
            const messageBytes = canonicalJoinIntroduction(unsigned);
            const key = await globalThis.crypto.subtle.importKey('raw', keyBytes.slice().buffer as ArrayBuffer, { name: 'Ed25519' }, false, ['verify']);
            return await globalThis.crypto.subtle.verify('Ed25519', key, signatureBytes.slice().buffer as ArrayBuffer, messageBytes.slice().buffer as ArrayBuffer);
        } catch {
            return false;
        }
    }

    private requireDeviceLifecycle(): DeviceLifecycleService {
        this.prepareDeviceControl();
        if (!this.deviceLifecycle || !this.deviceControlChannel) throw new Error('Device lifecycle requires a ready modern session.');
        return this.deviceLifecycle;
    }

    private prepareDeviceControl(): void {
        if (this.deviceControlChannel || !this.deviceLifecyclePersistence || !['active', 'persisted'].includes(this.runtime.lifecycle)) return;
        if (!this.roomId || !this.remoteAddress || !this.localIdentityId || !this.remoteIdentityCommitment) return;
        const roomId = this.roomId;
        const remoteAddress = this.remoteAddress;
        const localIdentityReference = this.localIdentityId;
        const remoteIdentityReference = this.remoteIdentityCommitment;
        this.deviceControlChannel = new AuthenticatedDeviceControlChannel(this.runtime.getAuthenticatedSession(), this.transport, {
            conversationId: roomId,
            localIdentityReference,
            remoteIdentityReference,
            requiresRoomBoundControlV2: async () => {
                const floor = await readRoomMessageVersionFloor(this.storage, roomId, remoteIdentityReference);
                return floor >= 1 || this.transport.activeTransport()?.requiresRoomMessageV1 === true;
            },
            assertCurrentIdentity: async () => {
                if (this.roomId !== roomId || this.remoteAddress !== remoteAddress || this.localIdentityId !== localIdentityReference ||
                    this.remoteIdentityCommitment !== remoteIdentityReference) throw new Error('Device control identity binding changed.');
                const contact = await this.registry.get(remoteAddress);
                if (!contact || contact.identityId !== remoteIdentityReference || contact.changeStatus !== 'unchanged') {
                    throw new Error('Device control identity requires review.');
                }
            },
        });
        this.deviceLifecycle = new DeviceLifecycleService(this.deviceLifecyclePersistence, {
            verify: async (context, authorization) => {
                const sender = context.authenticatedSender;
                if (!sender.verified || sender.userScope !== context.userScope || sender.deviceId !== authorization.authorDeviceId || sender.identityReference !== authorization.authorIdentityReference) throw new Error('Device authorization rejected.');
            },
        });
    }

    private deviceContext(): AuthenticatedDeviceContext {
        if (!this.localIdentityId || !this.localAddress) throw new Error('Device lifecycle identity is unavailable.');
        if (!this.userScope || !this.localDeviceId) throw new Error('Device account binding unavailable.');
        return new DeviceContextAuthority(this.runtime.getAuthenticatedSession(), this.roomId!,
            { deviceId: this.localDeviceId, identityReference: this.localIdentityId, userScope: this.userScope, verified: true }).localContext();
    }

    private async handleDeviceControl(message: DeviceControlMessage): Promise<void> {
        // Control delivery is deliberately fail-closed until a caller supplies a
        // target-side ceremony. Unknown or malformed controls are dropped.
        if (!this.remoteAddress || !this.userScope) return;
        const contact = await this.registry.get(this.remoteAddress);
        if (!contact || contact.verification !== 'verified' || contact.changeStatus !== 'unchanged') return;
        if (message.type === 'trust-state') {
            if (!this.trustEvents || !message.payload || typeof message.payload !== 'object') return;
            try {
                const current = await this.deviceTrust!.snapshot();
                if (!current.list.devices.some((entry) => entry.state === 'active' && entry.publicIdentityReference === contact.identityId)) return;
                const state = await this.trustEvents.accept(message.payload as TrustStateEvent);
                await this.deviceTrust!.recordFreshnessEvidence({ version: 1, deviceId: (message.payload as TrustStateEvent).deviceId, identityReference: (message.payload as TrustStateEvent).identityReference, epoch: (message.payload as TrustStateEvent).epoch, commitment: (message.payload as TrustStateEvent).commitment, evidenceId: (message.payload as TrustStateEvent).eventId });
                this.trustEpoch = state.list.epoch;
                const event = message.payload as TrustStateEvent;
                const local = state.list.devices.find((entry) => entry.deviceId === this.localDeviceId);
                if (event.deviceId === this.localDeviceId && event.state === 'revoked' && local?.state !== 'active') {
                    this.runtime.close();
                    this.callComposition = undefined;
                    this.callSignalTransport = undefined; this.pendingCallSignals.clear();
                }
                this.onDeviceControl?.(message as DeviceControlEvent);
                return;
            } catch { return; }
        }
        if (message.type === 'trust-state-request') {
            if (!this.deviceControlChannel || !this.deviceTrust) return;
            const state = await this.deviceTrust.snapshot();
            const peer = state.list.devices.find((entry) => entry.publicIdentityReference === contact.identityId);
            if (!peer) return;
            await this.deviceControlChannel.send({ type: 'trust-state-snapshot', payload: { version: 1, state } });
            return;
        }
        if (message.type === 'trust-state-snapshot') {
            const payload = message.payload as { version?: unknown; state?: LifecycleStateSnapshot } | undefined;
            if (payload?.version !== 1 || !payload.state || !this.deviceLifecyclePersistence || !this.deviceTrust || !this.userScope) return;
            const current = await this.deviceTrust.snapshot();
            const peer = current.list.devices.find((entry) => entry.publicIdentityReference === contact.identityId && entry.state === 'active');
            if (!peer) return;
            try {
                let state = current;
                if (payload.state.list.epoch === current.list.epoch + 1) {
                    if (!this.deviceLifecyclePersistence.installTrustUpdate) throw new Error('Trust update installation unavailable.');
                    await this.deviceLifecyclePersistence.installTrustUpdate(this.userScope, current, payload.state, { deviceId: peer.deviceId, identityReference: peer.publicIdentityReference });
                    state = payload.state;
                    this.deviceTrust = new DeviceTrustEnforcer(this.deviceLifecyclePersistence, this.userScope, this.localDeviceId!, this.localIdentityId!);
                    this.trustEvents = new TrustStateEventCoordinator(this.deviceTrust, this.userScope);
                } else if (payload.state.list.epoch !== current.list.epoch || payload.state.commitment !== current.commitment) throw new Error('Trust update is stale or incomplete.');
                this.configureFreshnessFrom(state);
                const sender = state.list.devices.find((entry) => entry.deviceId === peer.deviceId);
                if (!sender || sender.state !== 'active') throw new Error('Trust update sender rejected.');
                await this.deviceTrust.recordFreshnessEvidence({ version: 1, deviceId: sender.deviceId, identityReference: sender.publicIdentityReference, epoch: state.list.epoch, commitment: state.commitment, evidenceId: `snapshot:${state.list.epoch}:${sender.deviceId}` });
                this.trustEpoch = state.list.epoch;
                if (state.list.devices.find((entry) => entry.deviceId === this.localDeviceId)?.state !== 'active') {
                    this.runtime.close(); this.callComposition = undefined; this.callSignalTransport = undefined; this.pendingCallSignals.clear();
                }
                this.onDeviceControl?.(message as DeviceControlEvent);
            } catch {
                await this.deviceTrust.suspend(payload.state.list.epoch, payload.state.commitment).catch(() => undefined);
            }
            return;
        }
        if (message.type === 'enrollment-request' && this.deviceLifecycle) {
            const request = message.payload as EnrollmentRequest | undefined;
            if (!request || request.userScope !== this.userScope || request.requestedPublicIdentityReference !== contact.identityId) return;
            this.onDeviceControl?.(message as DeviceControlEvent);
            return;
        }
        if (message.type === 'enrollment-approval') {
            const packet = message.payload as EnrollmentApprovalPacket | undefined;
            if (!packet || packet.version !== 1 || packet.authorization.targetPublicIdentityReference !== this.localIdentityId || packet.authorization.authorIdentityReference !== contact.identityId) return;
            this.onDeviceControl?.(message as DeviceControlEvent);
            return;
        }
        if (message.type === 'enrollment-confirmation' && this.deviceLifecycle) {
            const payload = message.payload as { authorization?: DeviceAuthorization; confirmation?: import('../devices/lifecycle').EnrollmentConfirmation } | undefined;
            const authorization = payload?.authorization;
            const confirmation = payload?.confirmation;
            if (!authorization || !confirmation || authorization.authorDeviceId !== this.localDeviceId || authorization.authorIdentityReference !== this.localIdentityId || authorization.targetPublicIdentityReference !== contact.identityId) return;
            const targetContext = new DeviceContextAuthority(this.runtime.getAuthenticatedSession(), this.roomId!,
                { deviceId: authorization.targetDeviceId, identityReference: contact.identityId, userScope: authorization.userScope, verified: true }).localContext();
            const state = await this.deviceLifecycle.confirmEnrollment(authorization, targetContext, confirmation);
            this.configureFreshnessFrom(state);
            await this.deviceTrust!.recordFreshnessEvidence({ version: 1, deviceId: authorization.targetDeviceId, identityReference: authorization.targetPublicIdentityReference!, epoch: state.list.epoch, commitment: state.commitment, evidenceId: `enrollment:${confirmation.confirmationDigest}` });
            await this.deviceControlChannel!.send({ type: 'trust-state-snapshot', payload: { version: 1, state } });
            this.onDeviceControl?.(message as DeviceControlEvent);
        }
    }

    private configureFreshnessFrom(state: LifecycleStateSnapshot): void {
        this.deviceTrust?.configureFreshnessMembers(state.list.devices.filter((entry) => entry.state === 'active').map((entry) => entry.deviceId));
    }

    /** Sends the durable counterpart of an already verified local enrollment approval. */
    private async submitDurableEnrollment(authorization: DeviceAuthorization, targetDeviceId: string, targetIdentityReference: string): Promise<void> {
        if (!this.durableProofs || !this.userScope || !this.localDeviceId || !this.localIdentityId || this.trustEpoch === undefined || !this.remoteAddress) throw new Error('Durable device enrollment is unavailable.');
        if (authorization.operation !== 'enroll' || authorization.userScope !== this.userScope || authorization.authorDeviceId !== this.localDeviceId || authorization.authorIdentityReference !== this.localIdentityId || authorization.targetDeviceId !== targetDeviceId || authorization.targetPublicIdentityReference !== targetIdentityReference || authorization.previousEpoch !== this.trustEpoch) throw new Error('Durable device enrollment rejected.');
        const contact = await this.registry.get(this.remoteAddress);
        if (!contact || contact.identityId !== targetIdentityReference || contact.verification !== 'verified' || contact.changeStatus !== 'unchanged') throw new Error('Enrollment target identity is not authenticated.');
        let targetVerificationKey: string;
        try {
            const publicIdentity = JSON.parse(decoder.decode(fromBase64Url(contact.publicKey))) as VodozemacPublicIdentity;
            if (!publicIdentity || typeof publicIdentity.ed25519 !== 'string' || publicIdentity.ed25519.length < 40) throw new Error();
            targetVerificationKey = publicIdentity.ed25519;
        } catch { throw new Error('Enrollment target verification key is unavailable.'); }
        const createdAt = Date.now();
        const unsigned: Omit<EnrollmentEvent, 'signature'> = {
            version: 1, eventId: crypto.randomUUID(), accountIdentityReference: this.userScope,
            issuerDeviceId: this.localDeviceId, issuerIdentityReference: this.localIdentityId, issuerEpoch: this.trustEpoch,
            targetDeviceId, targetIdentityReference, targetVerificationKey, targetFingerprint: targetIdentityReference,
            nonce: crypto.randomUUID().replace(/-/g, ''), createdAt, expiresAt: createdAt + 30_000,
        };
        const event = await signEnrollmentEvent({ signControlEvent: (payload) => this.runtime.signControlEvent(payload) }, unsigned);
        const carrier = await this.durableProofs.acquire('device-control');
        await makeRequest<unknown, { event: EnrollmentEvent; deviceAuthorizationProof: typeof carrier.deviceAuthorizationProof; proofNonce: string }>('device-trust/enrollment', { method: 'POST', body: { event, ...carrier } });
    }

    /** Advances the pending durable target record to the confirmed local lifecycle epoch. */
    private async activateDurableEnrollment(): Promise<void> {
        if (!this.userScope || !this.localDeviceId || !this.localIdentityId || this.trustEpoch === undefined || this.trustEpoch < 1) throw new Error('Durable device activation is unavailable.');
        const createdAt = Date.now();
        const unsigned = { version: 1 as const, eventId: crypto.randomUUID(), accountIdentityReference: this.userScope,
            issuerDeviceId: this.localDeviceId, issuerIdentityReference: this.localIdentityId,
            targetDeviceId: this.localDeviceId, targetIdentityReference: this.localIdentityId,
            operation: 'activate' as const, previousEpoch: this.trustEpoch - 1, nextEpoch: this.trustEpoch,
            createdAt, expiresAt: createdAt + 30_000 };
        const signature = await this.runtime.signControlEvent(encoder.encode(JSON.stringify(unsigned)));
        await makeRequest<unknown, typeof unsigned & { signature: string }>('device-trust/activation', { method: 'POST', body: { ...unsigned, signature } });
    }

    /** Every protected operation observes the current lifecycle epoch. */
    private async assertCurrentDeviceTrust(): Promise<void> {
        if (!this.deviceTrust) throw new Error('Device trust is unavailable.');
        try {
            const state = await this.deviceTrust.snapshot();
            await this.deviceTrust.assertTrustedAt(state.list.epoch);
            if (this.trustEpoch !== undefined && state.list.epoch < this.trustEpoch) throw new Error('Device trust is stale.');
            this.trustEpoch = state.list.epoch;
        } catch (error) {
            this.runtime.close();
            this.callComposition = undefined;
            this.callSignalTransport = undefined; this.pendingCallSignals.clear();
            throw error;
        }
    }

    private async withTabLock<T>(conversationId: string, operation: () => Promise<T>, persistLease = false, signal?: AbortSignal): Promise<T> {
        const locks = (globalThis as typeof globalThis & { navigator?: { locks?: { request: (name: string, options: { signal?: AbortSignal }, callback: () => Promise<T>) => Promise<T> } } }).navigator?.locks;
        if (typeof (globalThis as typeof globalThis & { window?: unknown }).window === 'undefined') return operation();
        const browser = globalThis as typeof globalThis & { localStorage?: Storage };
        if (!browser.localStorage) {
            if (typeof process !== 'undefined' && process.env.NODE_ENV === 'test') return operation();
            throw new Error('Secure conversation requires a browser tab lock.');
        }
        const key = `k3ncrypt-tab-lease:${conversationId}`;
        const lockName = `k3ncrypt-modern:${conversationId}`;
        const now = Date.now();
        const current = browser.localStorage.getItem(key);
        const [owner, expires] = current?.split(':') ?? [];
        if (owner && owner !== this.tabOwnerId && Number(expires) > now) {
            // A live tab refreshes its lease every TAB_LEASE_MS / 3; a tab that closed without its unload handler (reload,
            // crash, killed mobile tab) leaves a lease that never moves. Watch it once before refusing.
            await new Promise((resolve) => setTimeout(resolve, STALE_LEASE_WATCH_MS));
            if (staleTabLease(current, browser.localStorage.getItem(key), this.tabOwnerId, Date.now()) === 'live') {
                throw new Error('This secure conversation is active in another tab.');
            }
        }
        if (this.fallbackLeaseKey !== key) {
            browser.localStorage.setItem(key, `${this.tabOwnerId}:${now + TAB_LEASE_MS}`);
            this.fallbackLeaseKey = key;
        }
        try {
            const result = locks ? await locks.request(lockName, { ...(signal ? { signal } : {}) }, operation) : await operation();
            if (persistLease) {
                if (this.fallbackLeaseTimer) clearInterval(this.fallbackLeaseTimer);
                this.fallbackLeaseTimer = setInterval(() => this.refreshFallbackLease(browser.localStorage!, key), TAB_LEASE_MS / 3);
            } else this.refreshFallbackLease(browser.localStorage, key);
            return result;
        } catch (error) {
            if (persistLease) this.releaseFallbackLease();
            throw error;
        }
    }

    private refreshFallbackLease(storage: Storage, key: string): void {
        if (this.fallbackLeaseKey === key) storage.setItem(key, `${this.tabOwnerId}:${Date.now() + TAB_LEASE_MS}`);
    }

    private releaseFallbackLease(): void {
        if (this.fallbackLeaseTimer) clearInterval(this.fallbackLeaseTimer);
        this.fallbackLeaseTimer = undefined;
        if (this.fallbackLeaseKey) {
            const storage = (globalThis as typeof globalThis & { localStorage?: Storage }).localStorage;
            const current = storage?.getItem(this.fallbackLeaseKey);
            if (current?.startsWith(`${this.tabOwnerId}:`)) storage?.removeItem(this.fallbackLeaseKey);
            this.fallbackLeaseKey = undefined;
        }
    }

    /**
     * `reviewOnly` is used only while opening a conversation: a pending number change must not
     * prevent the person from opening the chat to check the new number. Every content path
     * (send, receive, retry, calls, files, verify) still enforces an unchanged identity itself.
     */
    private async observe(address: string, identity: VodozemacPublicIdentity, expectedCommitment?: string, authenticatedInboundFirstContact = false, reviewOnly = false): Promise<void> {
        const fingerprint = await fingerprintVodozemacIdentity(identity);
        const known = await this.registry.get(address);
        if (!known && !authenticatedInboundFirstContact && (!expectedCommitment || fingerprint !== expectedCommitment)) {
            throw new Error('The invitation identity commitment is missing or does not match the published identity.');
        }
        const event = await this.registry.observe(address, {
            identityId: fingerprint,
            publicKey: encoder.encode(JSON.stringify(identity)),
            algorithm: 'Olm-Curve25519+Ed25519', verification: 'unverified',
        });
        await this.onContactChange?.(event.current);
        if ((event.kind === 'identity-changed' || event.current.changeStatus !== 'unchanged') && !(reviewOnly && event.current.changeStatus === 'changed-pending-review')) {
            throw numberChanged('This contact’s identity changed. Review it before continuing.');
        }
    }

    private async readPending(): Promise<PendingEnvelope[]> {
        const values = parseList<PendingEnvelope>(await this.storage.read(OUTBOX_RECORD, this.roomId!));
        if (values.length > MAX_PENDING || values.some((item) => !item || firstMessage(item.envelope) === undefined ||
            (item.clientId !== undefined && (typeof item.clientId !== 'string' || !item.clientId)) ||
            (item.senderOrigin !== undefined && !isSenderOriginMetadata(item.senderOrigin)))) {
            throw new Error('Modern pending delivery state is invalid.');
        }
        return values;
    }

    private async digest(envelope: EncryptedEnvelope): Promise<string> {
        const bytes = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(envelope))));
        return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    }
}

export interface ContactRemovalRequest { roomId: string; controlCapability: string; address: string; routingProof: string }

/** What the relay must be told when this device removes a contact. Undefined when this device never published an address in that room. */
export const readContactRemovalRequest = async (storage: SecureStorage, roomId: string, controlCapability: string): Promise<ContactRemovalRequest | undefined> => {
    const mode = await new ConversationModeStore(storage).read(roomId);
    if (mode?.localAddress && mode.routingProof) return { roomId, controlCapability, address: mode.localAddress, routingProof: mode.routingProof };
    const bytes = await storage.read(PUBLICATION_RECORD, 'local');
    const publication = bytes ? JSON.parse(decoder.decode(bytes)) as PublicationMarker : undefined;
    return publication?.roomId === roomId && publication.address && publication.routingProof
        ? { roomId, controlCapability, address: publication.address, routingProof: publication.routingProof } : undefined;
};

const ROOM_KEYED_RECORDS = [OUTBOX_RECORD, SEEN_RECORD, M1_SEEN_RECORD, ROOM_MESSAGE_SEEN_RECORD, SESSION_AUDIT_RECORD, SESSION_RENEWAL_RECORD,
    JOIN_INTRODUCTION_RECORD, JOIN_INTRODUCTION_SEEN_RECORD, 'vodozemac-session', 'conversation-protocol', SESSION_ARCHIVE_RECORD, SESSION_REPAIR_RECORD] as const;

/** Deletes this device's session, keys and pinned identity for a removed contact. The account identity is untouched. */
export const purgeRemovedConversation = async (storage: SecureStorage, roomId: string, remoteAddress?: string): Promise<void> => {
    for (const recordType of ROOM_KEYED_RECORDS) await storage.delete(recordType, roomId);
    if (remoteAddress) await storage.delete('contact-identity', remoteAddress);
    const bytes = await storage.read(PUBLICATION_RECORD, 'local');
    if (bytes && (JSON.parse(decoder.decode(bytes)) as PublicationMarker).roomId === roomId) await storage.delete(PUBLICATION_RECORD, 'local');
};
