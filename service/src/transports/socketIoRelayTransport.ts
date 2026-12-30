import socketIOClient, { Socket, type ManagerOptions, type SocketOptions } from 'socket.io-client';
import { relayConnected } from './relayConnected';
import { configContext } from '../configContext';
import type {
    CryptoChannel,
    EncryptedEnvelope,
    Transport,
    TransportCapabilities,
    TransportConnectionState,
    InboundTransportDecision,
    TransportEnvelopeHandler,
    TransportSendResult,
} from '../core/contracts';
import { callRelayServersFrom, type CallRelayIceServer } from '../core/contracts';
import type { chatJoinPayloadType } from '../public/types';
import type { DeviceProofCarrier, DeviceResourceContext } from '../devices/trustProtocol';
import type { DeviceProofOperation } from '../devices/deviceProofClient';
import { Logger } from '../utils/logger';
import { testDiagnosticsEnabled } from '../utils/testDiagnostics';
import { ROOM_MESSAGE_V1_FEATURE } from '../crypto/roomMessageV1';
import { SESSION_REPAIR_AUTH_FEATURE } from '../crypto/sessionStartGuard';
import { ROOM_CALL_SIGNAL_V2_FEATURE } from '../calls/callSecurityPolicy';

export type SocketListenerType = 'limit-reached' | 'delivered' | 'not-accepted' | 'on-alice-join' | 'on-alice-disconnect' | 'chat-message';
export type SubscriptionType = Map<string, Set<Function>>;

export type RawChatMessage = {
    id: string;
    timestamp: number;
    sender: string;
    envelope: EncryptedEnvelope;
    claimId?: string;
};
export type RawSignalMessage = { envelope: EncryptedEnvelope };

/** UX A11: open the relay over WebSocket directly, saving the polling handshake's round trips. Polling stays as the fallback. */
export const RELAY_SOCKET_OPTIONS: Partial<ManagerOptions & SocketOptions> = { transports: ['websocket', 'polling'], tryAllTransports: true };

export const JOIN_INTRODUCTION_FEATURE = 'join-introduction-v1';
// K3-308 (ADR 0010): a reader of release N knows `session-repair-auth-v1`, so a peer list holding it is not dropped.
const SUPPORTED_PROTOCOL_FEATURES = [JOIN_INTRODUCTION_FEATURE, ROOM_MESSAGE_V1_FEATURE, ROOM_CALL_SIGNAL_V2_FEATURE, SESSION_REPAIR_AUTH_FEATURE] as const;

const testOnlyTraceRecipientAck = (conversationId: string, relayId: string, mailboxClaimed: boolean): void => {
    const diagnostic = globalThis as typeof globalThis & {
        __k3ncryptMessageFlowEvents?: Array<{ eventId: string; roomId: string; relayId?: string; stage: string; state?: string }>;
        __K3NCRYPT_RECORD_MESSAGE_FLOW__?: (event: { eventId: string; roomId: string; relayId?: string; stage: string; state?: string }) => void;
    };
    if (!testDiagnosticsEnabled()) return;
    const prior = [...(diagnostic.__k3ncryptMessageFlowEvents ?? [])].reverse().find(event =>
        event.roomId === conversationId && event.relayId === relayId && event.stage === 'recipient-acceptance-returned');
    if (!prior) return;
    const event = { eventId: prior.eventId, roomId: conversationId, relayId, stage: 'recipient-transport-ack-issued', state: mailboxClaimed ? 'durable-mailbox-ack' : 'live-recipient-ack' };
    const events = diagnostic.__k3ncryptMessageFlowEvents ??= [];
    events.push(event);
    if (events.length > 256) events.splice(0, events.length - 256);
    diagnostic.__K3NCRYPT_RECORD_MESSAGE_FLOW__?.(event);
};

const WIRE_EVENTS = {
    LIMIT_REACHED: 'limit-reached',
    DELIVERED: 'delivered',
    NOT_ACCEPTED: 'not-accepted',
    ON_ALICE_JOIN: 'on-alice-join',
    ON_ALICE_DISCONNECT: 'on-alice-disconnect',
    CHAT_MESSAGE: 'chat-message',
    WEBRTC_SIGNAL: 'webrtc-session-description',
} as const;

type AckError = { error: string };
export type DeviceProofProvider = { acquire(operation: DeviceProofOperation, resource?: DeviceResourceContext): Promise<DeviceProofCarrier> };

/** Socket.IO implementation of the opaque relay transport boundary. */
export class SocketIoRelayTransport implements Transport {
    private readonly socket: Socket;
    private readonly eventHandlerLogger: Logger;
    private proofProvider?: DeviceProofProvider;
    private activeConversationId?: string;
    private desiredConversation?: { conversationId: string; peerRoutingId: string; controlCapability: string; routingProof?: string };
    private hasJoinedOnce = false;
    private connectionGeneration = 0;
    private joinedGeneration = -1;
    private joinedConversationId?: string;
    private peerProtocolFeatures = new Set<string>();
    private advertisedProtocolFeatures = new Set<string>();
    private joinInFlight?: { generation: number; conversationId: string; promise: Promise<void> };

    constructor(
        private readonly subscriptionContext: () => SubscriptionType,
        private readonly logger: Logger,
        private readonly onEnvelope: TransportEnvelopeHandler,
    ) {
        this.eventHandlerLogger = this.logger.createChild('eventHandler');
        this.socket = socketIOClient(`${configContext().baseUrl}/`, RELAY_SOCKET_OPTIONS);
        this.socket.on('connect', () => {
            this.connectionGeneration += 1;
            this.joinedGeneration = -1;
            this.joinedConversationId = undefined;
            relayConnected();
            void this.restoreChannelPresence();
        });
        this.socket.on('disconnect', () => {
            this.joinedGeneration = -1;
            this.joinedConversationId = undefined;
            this.peerProtocolFeatures.clear();
        });
        this.socket.on(WIRE_EVENTS.LIMIT_REACHED, (...args) => this.handleEvent('limit-reached', args));
        this.socket.on(WIRE_EVENTS.DELIVERED, (...args) => this.handleEvent('delivered', args));
        this.socket.on(WIRE_EVENTS.NOT_ACCEPTED, (...args) => this.handleEvent('not-accepted', args));
        this.socket.on(WIRE_EVENTS.ON_ALICE_JOIN, (payload: unknown) => {
            const features = payload && typeof payload === 'object' && !Array.isArray(payload)
                ? (payload as { protocolFeatures?: unknown }).protocolFeatures : payload;
            this.peerProtocolFeatures = new Set(this.parsePeerFeatures(features));
            this.handleEvent('on-alice-join', [payload]);
        });
        this.socket.on(WIRE_EVENTS.ON_ALICE_DISCONNECT, (...args) => this.handleEvent('on-alice-disconnect', args));
        this.socket.on(WIRE_EVENTS.CHAT_MESSAGE, (message: RawChatMessage, ack?: (response: { accepted: boolean; outcome?: string; reasonClass?: string }) => void) => {
            void this.acceptChatEnvelope(message, ack);
        });
        this.socket.on(WIRE_EVENTS.WEBRTC_SIGNAL, (message: RawSignalMessage) => {
            const conversationId = this.joinedConversationId ?? this.desiredConversation?.conversationId;
            void this.onEnvelope({ ...(conversationId ? { conversationId } : {}), channel: 'signaling', envelope: message.envelope }).catch(() => undefined);
        });
    }

    public async start(): Promise<void> {
        // socket.io-client starts connecting when constructed.
    }

    public async stop(): Promise<void> {
        this.desiredConversation = undefined;
        this.hasJoinedOnce = false;
        this.joinedGeneration = -1;
        this.joinedConversationId = undefined;
        this.activeConversationId = undefined;
        this.peerProtocolFeatures.clear();
        this.socket.disconnect();
    }

    public setDeviceProofProvider(provider: DeviceProofProvider | undefined): void { this.proofProvider = provider; }

    public async join(conversationId: string, peerRoutingId: string, controlCapability: string, routingProof?: string): Promise<void> {
        if (this.desiredConversation?.conversationId !== conversationId) this.peerProtocolFeatures.clear();
        this.activeConversationId = conversationId;
        const desired = { conversationId, peerRoutingId, controlCapability, routingProof };
        this.desiredConversation = desired;
        await this.ensureChannelPresence(desired);
    }

    /** Fire-and-forget by design: the answer only says whether the peer is in the room right now; any failure is 'unknown'. */
    public async requestCallWake(kind: 'ring' | 'cancel', wakeId: string, recipientRoutingId: string, timeoutMs = 4_000): Promise<'present' | 'absent' | 'unknown'> {
        const desired = this.desiredConversation;
        // `desired.peerRoutingId` is this device's own address in the room (it is sent as userID on join), never the contact's.
        if (!desired || !this.proofProvider || !this.socket.connected || !recipientRoutingId || recipientRoutingId === desired.peerRoutingId) return 'unknown';
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const carrier = await this.proofProvider.acquire('relay:signal', { conversationId: desired.conversationId });
            if (!carrier) return 'unknown';
            const response = await Promise.race([
                this.emitWithAck<{ status?: string; peer?: string }>('call-wake', { version: 1, kind, wakeId, recipientRoutingId, ...carrier, proofOperation: 'relay:signal' }),
                new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), timeoutMs); }),
            ]);
            return response?.peer === 'present' ? 'present' : response?.peer === 'absent' ? 'absent' : 'unknown';
        } catch { return 'unknown'; } finally { if (timer !== undefined) clearTimeout(timer); }
    }

    /**
     * K3-307: content-free request for a fresh session from the other participant of this room. Never throws. False only when
     * it clearly did not go out or the relay said no; undefined (K3-304) when no answer came in time or the connection was lost.
     */
    public async requestSessionRepair(timeoutMs = 4_000, authenticatedRequest?: { canonicalUnsignedJson: string; signature: string }): Promise<boolean | undefined> {
        const desired = this.desiredConversation;
        if (!desired || !this.proofProvider || !this.socket.connected) return false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const carrier = await this.proofProvider.acquire('relay:signal', { conversationId: desired.conversationId });
            if (!carrier || !this.socket.connected) return false; // Socket.IO would keep it for the next connection
            const response = await Promise.race([
                this.emitWithAck<{ status?: string; forwarded?: boolean }>('session-repair-request', { version: 1, ...carrier, proofOperation: 'relay:signal', ...(authenticatedRequest ? { authenticatedRequest } : {}) }),
                new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), timeoutMs); }),
            ]);
            return response?.status === 'ok' ? response.forwarded === true : undefined;
        } catch { return false; } finally { if (timer !== undefined) clearTimeout(timer); }
    }

    private sessionRepairHandler?: (authenticatedRequest?: unknown) => void;
    /** K3-307/K3-308: the relay forwards the peer's request, with the signed request if any; the conversation decides. */
    public onSessionRepairRequested(handler: (authenticatedRequest?: unknown) => void): void {
        if (!this.sessionRepairHandler) this.socket.on('session-repair-requested', (payload?: { roomId?: unknown; authenticatedRequest?: unknown }) => {
            if (payload?.roomId !== undefined && payload.roomId !== this.desiredConversation?.conversationId) return; // finding 9
            try { this.sessionRepairHandler?.(payload?.authenticatedRequest); } catch { /* best effort */ }
        });
        this.sessionRepairHandler = handler;
    }

    /** Short-lived TURN servers for a call in this room ([] when the relay has none or on any failure). */
    public async requestCallRelay(timeoutMs = 4_000): Promise<CallRelayIceServer[]> {
        const desired = this.desiredConversation;
        if (!desired || !this.proofProvider || !this.socket.connected) return [];
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const carrier = await this.proofProvider.acquire('relay:signal', { conversationId: desired.conversationId });
            if (!carrier) return [];
            const response = await Promise.race([
                this.emitWithAck<{ status?: string; iceServers?: unknown }>('call-relay-credentials', { version: 1, ...carrier, proofOperation: 'relay:signal' }),
                new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), timeoutMs); }),
            ]);
            return response?.status === 'ok' ? callRelayServersFrom(response.iceServers) : [];
        } catch { return []; } finally { if (timer !== undefined) clearTimeout(timer); }
    }

    public waitForPeerJoin(timeoutMs: number): { promise: Promise<boolean>; cancel: () => void } {
        let finish: (joined: boolean) => void = () => undefined;
        const promise = new Promise<boolean>((resolve) => { finish = resolve; });
        const onJoin = (): void => done(true);
        const timer = setTimeout(() => done(false), timeoutMs);
        const done = (joined: boolean): void => { clearTimeout(timer); this.socket.off(WIRE_EVENTS.ON_ALICE_JOIN, onJoin); this.peerJoinWaiters.delete(onJoin); finish(joined); };
        this.socket.on(WIRE_EVENTS.ON_ALICE_JOIN, onJoin);
        this.peerJoinWaiters.add(onJoin);
        return { promise, cancel: () => done(false) };
    }
    private readonly peerJoinWaiters = new Set<() => void>();

    public peerSupportsFeature(feature: string): boolean {
        return this.peerProtocolFeatures.has(feature);
    }

    public setProtocolFeatures(features: readonly string[]): void {
        if (features.some((feature) => !SUPPORTED_PROTOCOL_FEATURES.includes(feature as typeof SUPPORTED_PROTOCOL_FEATURES[number])) ||
            new Set(features).size !== features.length) throw new Error('Unsupported relay protocol feature.');
        this.advertisedProtocolFeatures = new Set(features);
    }

    /** Called only after the conversation transition has released its local lock. */
    public async requestMailboxReplay(): Promise<void> {
        if (!this.isCurrentChannelJoined()) throw new Error('Authenticated relay channel join is required before mailbox replay.');
        const startedAt = Date.now();
        try {
            await this.emitWithAck<{ status: 'accepted' }>('mailbox-replay', {});
        } finally {
            if (testDiagnosticsEnabled()) console.info(`k3ncrypt-mailbox-replay:completed elapsedMs=${Date.now() - startedAt}`);
        }
    }

    public async sendEnvelope(
        channel: CryptoChannel,
        envelope: EncryptedEnvelope,
        recipientRoutingId?: string,
        proofOperation?: DeviceProofOperation,
    ): Promise<TransportSendResult> {
        const desired = this.desiredConversation;
        if (!desired) throw new Error('Join a conversation before sending relay operations.');
        await this.ensureChannelPresence(desired);
        if (channel === 'message') {
            const operation = proofOperation ?? 'relay:message';
            const carrier = this.proofProvider ? await this.proofProvider.acquire(operation, this.activeConversationId ? { conversationId: this.activeConversationId } : undefined) : undefined;
            const response = await this.emitWithAck<{ id: string; timestamp: number; terminalRejection?: unknown }>('chat-message', { envelope, ...(recipientRoutingId ? { recipientRoutingId } : {}), ...(carrier ? { ...carrier, proofOperation: operation } : {}) });
            return { id: response.id, timestamp: response.timestamp, ...(response.terminalRejection === true ? { terminalRejection: true as const } : {}) };
        }
        const operation = proofOperation ?? 'relay:signal';
        const carrier = this.proofProvider ? await this.proofProvider.acquire(operation, this.activeConversationId ? { conversationId: this.activeConversationId } : undefined) : undefined;
        await this.emitWithAck<{ status: string }>('webrtc-signal', { envelope, ...(carrier ? { ...carrier, proofOperation: operation } : {}) });
        return {};
    }

    public connectionState(): TransportConnectionState {
        if (this.socket.connected) {
            return 'connected';
        }
        return this.socket.disconnected ? 'stopped' : 'connecting';
    }

    /** Safe local diagnostics for development call-routing checks. */
    public async testOnlyRelayRegistration(): Promise<{ connected: boolean; joinAcknowledged: boolean; channelHash?: string }> {
        if (!testDiagnosticsEnabled()) throw new Error('Test-only diagnostics are disabled.');
        const conversationId = this.desiredConversation?.conversationId;
        let channelHash: string | undefined;
        if (conversationId && globalThis.crypto?.subtle) {
            const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(conversationId)));
            channelHash = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
        }
        return {
            connected: this.connectionState() === 'connected',
            joinAcknowledged: Boolean(conversationId && this.activeConversationId === conversationId && this.isCurrentChannelJoined()),
            ...(channelHash ? { channelHash } : {}),
        };
    }

    private isCurrentChannelJoined(): boolean {
        return this.socket.connected !== false && !!this.desiredConversation &&
            this.joinedGeneration === this.connectionGeneration &&
            this.joinedConversationId === this.desiredConversation.conversationId;
    }

    /**
     * Socket.IO presence is scoped to one connection. Re-authenticate every
     * new connection generation with a fresh device proof before replay or
     * protected transport operations can proceed.
     */
    private async restoreChannelPresence(): Promise<void> {
        const desired = this.desiredConversation;
        // On first boot, the explicit join below owns registration. This
        // handler is for restoring presence after an already-joined socket
        // loses its connection; persisted conversations call join() again
        // after page reload through the normal vault restore path.
        if (!desired || !this.hasJoinedOnce) return;
        try {
            await this.ensureChannelPresence(desired);
            await this.requestMailboxReplay();
        } catch {
            // Keep the desired channel so a subsequent Socket.IO reconnect can
            // retry with a fresh proof. Protected sends also retry the join.
        }
    }

    private async ensureChannelPresence(desired: { conversationId: string; peerRoutingId: string; controlCapability: string; routingProof?: string }): Promise<void> {
        if (this.desiredConversation !== desired && this.desiredConversation?.conversationId !== desired.conversationId) {
            throw new Error('Conversation changed before relay registration.');
        }
        const generation = this.connectionGeneration;
        if (this.isCurrentChannelJoined()) return;
        const existing = this.joinInFlight;
        if (existing?.generation === generation && existing.conversationId === desired.conversationId) {
            await existing.promise;
            return;
        }
        const promise = (async () => {
            await this.waitForSocketConnection();
            if (generation !== this.connectionGeneration) {
                await this.ensureChannelPresence(this.desiredConversation ?? desired);
                return;
            }
            const carrier = this.proofProvider ? await this.proofProvider.acquire('relay:message', { conversationId: desired.conversationId }) : undefined;
            const payload: chatJoinPayloadType = {
                channelID: desired.conversationId,
                userID: desired.peerRoutingId,
                controlCapability: desired.controlCapability,
                ...(desired.routingProof ? { routingProof: desired.routingProof } : {}),
                ...(carrier ? carrier : {}),
                ...(this.advertisedProtocolFeatures.size ? { protocolFeatures: [...this.advertisedProtocolFeatures] } : {}),
            };
            const response = await this.emitWithAck<{ status: 'accepted'; peerFeatures?: unknown }>('chat-join', payload);
            const wasPresent = this.peerProtocolFeatures.size > 0;
            this.peerProtocolFeatures = new Set(this.parsePeerFeatures(response?.peerFeatures));
            // After a relay restart the contact may have rejoined first: the join answer is then the only sign they are back.
            if (!wasPresent && this.peerProtocolFeatures.size > 0 && this.desiredConversation?.conversationId === desired.conversationId) {
                for (const waiter of [...this.peerJoinWaiters]) waiter();
            }
            if (this.desiredConversation?.conversationId !== desired.conversationId) {
                throw new Error('Conversation changed before relay registration completed.');
            }
            if (generation === this.connectionGeneration) {
                this.joinedGeneration = generation;
                this.joinedConversationId = desired.conversationId;
                this.hasJoinedOnce = true;
            }
            else await this.ensureChannelPresence(this.desiredConversation);
        })();
        this.joinInFlight = { generation, conversationId: desired.conversationId, promise };
        try {
            await promise;
        } finally {
            if (this.joinInFlight?.promise === promise) this.joinInFlight = undefined;
        }
    }

    private async waitForSocketConnection(): Promise<void> {
        // Socket.IO buffers emits while disconnected, but an authorization
        // proof could expire before that buffered join is sent. Wait for the
        // actual transport connection before acquiring and emitting the proof.
        if (this.socket.connected !== false) return;
        await new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => finish(new Error('Relay connection timed out.')), 15_000);
            const onConnect = (): void => finish();
            const onConnectError = (): void => finish(new Error('Relay connection failed.'));
            const finish = (error?: Error): void => {
                clearTimeout(timeout);
                this.socket.off('connect', onConnect);
                this.socket.off('connect_error', onConnectError);
                if (error) reject(error); else resolve();
            };
            this.socket.on('connect', onConnect);
            this.socket.on('connect_error', onConnectError);
            if (this.socket.connected) finish();
        });
    }

    private parsePeerFeatures(value: unknown): string[] {
        if (!Array.isArray(value) || value.length > SUPPORTED_PROTOCOL_FEATURES.length ||
            value.some((feature) => typeof feature !== 'string' || !SUPPORTED_PROTOCOL_FEATURES.includes(feature as typeof SUPPORTED_PROTOCOL_FEATURES[number])) ||
            new Set(value).size !== value.length) return [];
        return value as string[];
    }

    public capabilities(): TransportCapabilities {
        return { envelopes: true, blobs: false, localOnly: false };
    }

    private async acceptChatEnvelope(message: RawChatMessage, ack?: (response: { accepted: boolean; outcome?: string; reasonClass?: string }) => void): Promise<void> {
        try {
            const conversationId = this.joinedConversationId ?? this.desiredConversation?.conversationId;
            if (!conversationId) throw new Error('No room channel is bound.');
            const result = await this.onEnvelope({
                conversationId,
                channel: 'message',
                envelope: message.envelope,
                messageId: message.id,
                senderRoutingId: message.sender,
                timestamp: message.timestamp,
                ...(message.claimId ? { mailboxClaimId: message.claimId } : {}),
            });
            const decision: InboundTransportDecision = typeof result === 'boolean'
                ? { outcome: result ? 'accepted' : 'retryable' } : result;
            if (decision.outcome === 'accepted') {
                if (!message.claimId) this.socket.emit('received', { id: message.id });
                testOnlyTraceRecipientAck(conversationId, message.id, Boolean(message.claimId));
                ack?.({ accepted: true, outcome: 'accepted' });
                return;
            }
            if (decision.outcome === 'permanent-rejection' && message.claimId && !this.isUuid(message.claimId)) {
                ack?.({ accepted: false, outcome: 'retryable' });
                return;
            }
            if (decision.outcome === 'permanent-rejection' && message.claimId) {
                const response = await this.emitWithAck<{ status?: unknown }>('recipient-rejected', {
                    id: message.id,
                    roomId: conversationId,
                    claimId: message.claimId,
                    reasonClass: decision.reasonClass,
                });
                if (response.status === 'rejected' || response.status === 'duplicate') {
                    ack?.({ accepted: false, outcome: 'permanent-rejection', reasonClass: decision.reasonClass });
                    return;
                }
                ack?.({ accepted: false, outcome: 'retryable' });
                return;
            }
            ack?.(decision.outcome === 'permanent-rejection'
                ? { accepted: false, outcome: decision.outcome, reasonClass: decision.reasonClass }
                : { accepted: false, outcome: 'retryable' });
        } catch {
            // Transient local/relay failures remain eligible after their claim lease expires.
            ack?.({ accepted: false, outcome: 'retryable' });
        }
    }

    private isUuid(value: string): boolean { return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value); }

    private emitWithAck<T>(event: string, payload: unknown): Promise<T> {
        return new Promise((resolve, reject) => {
            this.socket.emit(event, payload, (response: (T & Partial<AckError>) | AckError) => {
                if (response && typeof response === 'object' && 'error' in response && response.error) {
                    reject(new Error(response.error));
                    return;
                }
                resolve(response as T);
            });
        });
    }

    private handleEvent(listener: SocketListenerType, args: unknown[]): void {
        this.eventHandlerLogger.withInvocationId().log(`event: ${listener}`);
        this.subscriptionContext().get(listener)?.forEach((callback) => callback(...args));
    }
}
