/** Versioned, transport-independent wire container. Payload details belong to the selected crypto implementation. */
export interface EncryptedEnvelope {
    readonly version: number;
    readonly strategy: string;
    readonly data: unknown;
}

/** Logical encrypted channels. They are independent of any network transport. */
export type CryptoChannel = 'message' | 'signaling';

export interface InboundTransportEnvelope {
    /** Derived from the joined room channel, never accepted from event payload. */
    readonly conversationId?: string;
    readonly channel: CryptoChannel;
    readonly envelope: EncryptedEnvelope;
    readonly messageId?: string;
    readonly senderRoutingId?: string;
    readonly timestamp?: number;
    /** Present only for a relay mailbox delivery and changes on every lease claim. */
    readonly mailboxClaimId?: string;
}

export type PermanentInboundRejectionReason = 'authenticated-invalid' | 'unsupported-message' | 'identity-changed';
export type InboundTransportDecision =
    | { readonly outcome: 'accepted' }
    | { readonly outcome: 'retryable' }
    | { readonly outcome: 'permanent-rejection'; readonly reasonClass: PermanentInboundRejectionReason };
export type TransportEnvelopeHandler = (message: InboundTransportEnvelope) => Promise<boolean | InboundTransportDecision>;
export type TransportDeliveryStatusHandler = (eventId: string, status: 'accepted' | 'rejected') => void;

/**
 * Owns one conversation's cryptographic state and lifecycle.
 *
 * The current implementation is a legacy invite-secret adapter. Future
 * ratcheted implementations must be supplied by a reviewed library and can
 * satisfy this contract without exposing their private state to transports.
 */
export interface CryptoSession {
    readonly encrypted: boolean;
    readonly ready: boolean;
    initialize(secret: string): Promise<void>;
    encrypt(channel: CryptoChannel, plaintext: ArrayBuffer): Promise<EncryptedEnvelope>;
    decrypt(channel: CryptoChannel, envelope: EncryptedEnvelope): Promise<ArrayBuffer>;
    destroy(): void;
}

/** Current IDs are routing-scoped only; they are not cryptographic identities. */
export interface LegacyRoutingIdentity {
    readonly kind: 'legacy-ephemeral-routing';
    readonly routingId: string;
}

/** Port for the future local cryptographic identity implementation. */
/** A device-local identity is distinct from room, socket, and transport peer IDs. */
export interface MessagingIdentity {
    readonly identityId: string;
    readonly publicKey: Uint8Array;
    readonly algorithm: string;
}

/** Local record that will own one messaging identity without becoming a server account. */
export interface AppLocalIdentity {
    readonly localId: string;
    readonly messagingIdentity: MessagingIdentity;
    readonly createdAt: number;
}

/** A verified or unverified public identity belonging to another person/device. */
export interface ContactIdentity extends MessagingIdentity {
    readonly displayName?: string;
    readonly verification: 'unknown' | 'unverified' | 'verified';
}

/** Ephemeral address used by a transport. It is never an identity key. */
export interface TransportPeer {
    readonly transport: string;
    readonly routingId: string;
}

export interface IdentityManager<TIdentity = MessagingIdentity> {
    getOrCreate(): Promise<TIdentity>;
    lock(): void;
}

export type TransportConnectionState = 'stopped' | 'connecting' | 'connected' | 'degraded';
export interface TransportSendResult { readonly id?: string; readonly timestamp?: number; readonly terminalRejection?: true; }

export interface TransportCapabilities {
    readonly envelopes: boolean;
    readonly blobs: boolean;
    readonly localOnly: boolean;
}

/** A transport handles opaque envelopes and never receives plaintext or keys. */
export interface Transport {
    start(): Promise<void>;
    stop(): Promise<void>;
    join(conversationId: string, peerRoutingId: string, controlCapability: string, routingProof?: string): Promise<void>;
    sendEnvelope(channel: CryptoChannel, envelope: EncryptedEnvelope, recipientRoutingId?: string, proofOperation?: string): Promise<TransportSendResult>;
    sendBlob?(ciphertext: ArrayBuffer): Promise<void>;
    connectionState(): TransportConnectionState;
    capabilities(): TransportCapabilities;
    /** Optional peer feature negotiation supplied by the relay join acknowledgement. */
    peerSupportsFeature?(feature: string): boolean;
    /** Future multiplexed transports set this to reject legacy unbound message payloads. */
    readonly requiresRoomMessageV1?: boolean;
    /** Opts a protocol-aware caller into advertising only explicitly enabled features. */
    setProtocolFeatures?(features: readonly string[]): void;
    /** Dispatch-scoped evidence from the encrypted, room-and-pin-bound message-version floor. Not authorization. */
    setAuthenticatedMessageVersionFloor?(floor: 0 | 1): void;
    /** Asks the relay to wake the peer's phone for a call (or cancel that wake). Best effort; resolves 'unknown' on any failure. */
    requestCallWake?(kind: 'ring' | 'cancel', wakeId: string, recipientRoutingId: string, timeoutMs?: number): Promise<'present' | 'absent' | 'unknown'>;
    /** Short-lived TURN servers for a call in this room, or [] when the relay has none. Best effort; never throws. */
    requestCallRelay?(timeoutMs?: number): Promise<CallRelayIceServer[]>;
    /** Resolves true when the peer joins the room, false on timeout or cancel. */
    waitForPeerJoin?(timeoutMs: number): { promise: Promise<boolean>; cancel: () => void };
    /**
     * K3-307: asks the other participant for a fresh session (content-free). True when the relay forwarded it, false when it
     * clearly did not, undefined (K3-304) when nobody can tell: no answer in time, or the connection was lost. Never throws.
     */
    /** K3-308: `authenticatedRequest` (the signed request) is passed to the relay unchanged when given. */
    requestSessionRepair?(timeoutMs?: number, authenticatedRequest?: { canonicalUnsignedJson: string; signature: string }): Promise<boolean | undefined>;
    /** K3-307: called when the other participant asks this device for a fresh session (content-free). */
    /** K3-308: `authenticatedRequest` is the signed request when the frame carries one (ADR 0010); verify before use. */
    onSessionRepairRequested?(handler: (authenticatedRequest?: unknown) => void): void;
}

/** Chooses among transports without creating or resetting cryptographic state. */
export interface TransportManager {
    start(): Promise<void>;
    stop(): Promise<void>;
    join(conversationId: string, peerRoutingId: string, controlCapability: string, routingProof?: string): Promise<void>;
    sendEnvelope(channel: CryptoChannel, envelope: EncryptedEnvelope, recipientRoutingId?: string, proofOperation?: string): Promise<TransportSendResult>;
    activeTransport(): Transport | undefined;
    /** Optional room transport hook for registering its immutable inbound handler. */
    setEnvelopeHandler?(handler: TransportEnvelopeHandler | undefined): void;
    /** Optional transport status hook; the manager must scope statuses to its immutable room. */
    setDeliveryStatusHandler?(handler: TransportDeliveryStatusHandler | undefined): void;
}

/**
 * A transport-manager view permanently bound to one conversation. The current
 * implementation still delegates to the existing one-room relay transport;
 * future multiplexed transports can implement this boundary without allowing
 * callers to substitute a mutable active-room ID on each operation.
 */
export interface RoomTransport extends TransportManager {
    readonly roomId: string;
    connect(peerRoutingId: string, controlCapability: string, routingProof?: string): Promise<void>;
    close(): Promise<void>;
}

/**
 * Storage port for encrypted-at-rest records. Implementations must not accept
 * plaintext secret records unless their encryption boundary is explicit.
 */
export type UnlockSecretType = 'passphrase' | 'password' | 'pin';
export interface CallRelayIceServer { urls: string[]; username: string; credential: string; }

/** Only turn:/turns: entries with string credentials from a relay answer; anything else is dropped. */
export const callRelayServersFrom = (value: unknown): CallRelayIceServer[] => (Array.isArray(value) ? value : []).slice(0, 4).flatMap((entry) => {
    const server = entry as Partial<CallRelayIceServer> | null;
    if (!server || typeof server.username !== 'string' || typeof server.credential !== 'string' || !Array.isArray(server.urls)) return [];
    const urls = server.urls.filter((url): url is string => typeof url === 'string' && /^turns?:/.test(url)).slice(0, 6);
    return urls.length ? [{ urls, username: server.username, credential: server.credential }] : [];
});

export interface SecureRecordUpdate { recordType: string; recordId: string; expected: ArrayBuffer | undefined; next: ArrayBuffer; }

export interface SecureStorage {
    compareAndSwapRecords?(updates: readonly SecureRecordUpdate[]): Promise<boolean>;
    /** Read-only, bounded metadata enumeration; no record contents are returned. */
    listRecordIds?(recordType: string, limit: number): Promise<{ recordIds: string[]; truncated: boolean }>;
    initializeWithPassphrase(secret: string, type?: UnlockSecretType): Promise<void>;
    unlock(secret: string): Promise<void>;
    lock(): void;
    changeUnlockSecret(currentSecret: string, nextSecret: string, nextType: UnlockSecretType): Promise<void>;
    isLocked(): boolean;
    read(recordType: string, recordId: string): Promise<ArrayBuffer | undefined>;
    write(recordType: string, recordId: string, plaintext: ArrayBuffer): Promise<void>;
    delete(recordType: string, recordId: string): Promise<void>;
    withVodozemacPickleKey<T>(operation: (key: Uint8Array) => Promise<T>): Promise<T>;
}

/** Non-secret preferences have a separate port so they cannot be mistaken for encrypted records. */
export interface PublicPreferences {
    read(key: string): Promise<string | undefined>;
    write(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
}

/** Stores only locally encrypted attachment bytes and opaque metadata. */
export interface AttachmentStore {
    readCiphertext(id: string): Promise<ArrayBuffer | undefined>;
    writeCiphertext(id: string, value: ArrayBuffer): Promise<void>;
    delete(id: string): Promise<void>;
}
