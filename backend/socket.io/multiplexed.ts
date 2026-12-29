import { onSafe, type Ack } from './safeAck';
import { recordAdmittedPushRoute } from '../push/privateWake';
import { requestCallWake, validWakeId } from '../push/callWake';
import { diagnose } from '../operations/eventCounters';
import { countEvent } from '../operations/metrics';
import { authorizeCurrentRouting, bindVerifiedRouting, boundRoutingDevice, currentRoutingIdentity, durableRoutingEnabled, routingOwnershipStore, routingState, routingStateBindsDevice } from '../security/routingOwnership';
import { randomUUID } from 'crypto';
import type { Server } from 'socket.io';
import db from '../db';
import { LINK_COLLECTION, PREKEY_COLLECTION } from '../db/const';
import { authorizeRoomControl, isValidControlCapability, isValidRoomId } from '../security/controlCapability';
import { durableDeviceTrustAuthority, MongoDeviceTrustStore } from '../security/durableDeviceTrust';
import type { DeviceAuthorizationProof, DeviceOperation, DeviceResourceContext } from '../security/deviceTrust';
import getClientInstance from './clients';
import type { CustomSocket, WireEnvelope } from './index';
import { RateLimiter } from './rateLimiter';
import { storeRoomEnvelope } from './roomEnvelopeStore';
import { observeMailboxHead } from './mailboxHeadDiagnostics';
import { CALL_RELAY_TTL_SECONDS, mintCallRelayCredentials } from './callRelayCredentials';
import { parseAuthenticatedRepairRequest, sessionRepairForwardingEnabled, sessionRepairLimiter, type AuthenticatedRepairRequest } from './sessionRepair';
import { peerFeaturesFor, SUPPORTED_PROTOCOL_FEATURES } from './protocolFeatures';

const MUX_REPAIR_KEYS = ['deviceAuthorizationProof', 'proofNonce', 'proofOperation', 'roomId', 'version'] as const;

import { muxRelayEnabled } from '../security/muxFeatureGate';
export { muxRelayEnabled } from '../security/muxFeatureGate';

export const MUX_PROTOCOL_VERSION = 1;
export const MUX_MAX_ROOM_SUBSCRIPTIONS = 128;
const PRODUCTION_MUX_SUBSCRIPTION_LEASE_MS = 5 * 60_000;
const testMuxLeaseEnabled = process.env.NODE_ENV === 'test' ||
  (process.env.NODE_ENV === 'development' && process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY === 'true');
const testMuxLeaseMs = testMuxLeaseEnabled ? Number(process.env.K3NCRYPT_TEST_MUX_SUBSCRIPTION_LEASE_MS) : NaN;
export const MUX_SUBSCRIPTION_LEASE_MS = Number.isSafeInteger(testMuxLeaseMs) && testMuxLeaseMs >= 2_000 && testMuxLeaseMs <= PRODUCTION_MUX_SUBSCRIPTION_LEASE_MS
  ? testMuxLeaseMs : PRODUCTION_MUX_SUBSCRIPTION_LEASE_MS;
const PRODUCTION_MUX_MAILBOX_LEASE_MS = 30_000;
const muxMailboxLeaseMs = (): number => {
  const testLeaseMs = testMuxLeaseEnabled ? Number(process.env.K3NCRYPT_TEST_MUX_MAILBOX_LEASE_MS) : NaN;
  return Number.isSafeInteger(testLeaseMs) && testLeaseMs >= 100 && testLeaseMs <= PRODUCTION_MUX_MAILBOX_LEASE_MS
    ? testLeaseMs : PRODUCTION_MUX_MAILBOX_LEASE_MS;
};
const MUX_DELIVERY_ACK_MS = 10_000;
const MUX_MAILBOX_RETRY_MARGIN_MS = 25;
const MUX_OFFLINE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MUX_MAX_OFFLINE_PER_MAILBOX = 64;
const MUX_MAX_ENVELOPE_BYTES = 32 * 1024;
const MUX_MAX_PENDING_OPERATIONS = 64;
const FEATURES = SUPPORTED_PROTOCOL_FEATURES;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type MuxRoomSubscription = {
  readonly version: 1;
  readonly roomId: string;
  readonly routingAddress: string;
  readonly peerRoutingAddress: string;
  readonly connectionGeneration: string;
  readonly nonce: string;
  readonly expiresAt: number;
  readonly controlCapability: string;
  readonly routingProof: string;
  readonly protocolFeatures: readonly string[];
};

type ProofCarrier = {
  deviceAuthorizationProof: DeviceAuthorizationProof;
  proofNonce: string;
  proofOperation: DeviceOperation;
};

type MuxServer = Pick<Server, 'sockets'>;
type DeviceSocket = { socketId: string; generation: string; socket: CustomSocket };
const deviceSockets = new Map<string, DeviceSocket>();
type OperationQueue = { tail: Promise<void>; pending: number };
const operationQueues = new WeakMap<CustomSocket, OperationQueue>();
const subscriptionTimers = new WeakMap<CustomSocket, Map<string, ReturnType<typeof setTimeout>>>();
const muxRoomSockets = new Map<string, Map<string, CustomSocket>>();
const roomOwnershipLocks = new Map<string, Promise<void>>();
type MailboxPump = { socket: CustomSocket; subscription: MuxRoomSubscription; running: boolean; requested: boolean; timer?: ReturnType<typeof setTimeout> };
const mailboxPumps = new Map<string, MailboxPump>();
const clients = getClientInstance();
const relayServers = new WeakMap<CustomSocket, MuxServer>();
const legacyMailboxWakeups = new WeakMap<CustomSocket, () => void>();
export const registerLegacyMailboxWakeup = (socket: CustomSocket, wake: () => void): void => { legacyMailboxWakeups.set(socket, wake); };
const muxOperationRateLimiter = new RateLimiter({ capacity: 160, refillPerSecond: 20 });

const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const deviceKey = (account: string, device: string): string => `${account}\0${device}`;
const roomOwnerKey = (roomId: string, address: string): string => `${roomId}\0${address}`;
const mailboxPumpKey = (roomId: string, mailbox: string): string => `${roomId}\0${mailbox}`;
const isCurrentMuxSocket = (socket: CustomSocket): boolean => !!socket.accountIdentityReference && !!socket.deviceId &&
  deviceSockets.get(deviceKey(socket.accountIdentityReference, socket.deviceId))?.socketId === socket.id;
const enqueue = (socket: CustomSocket, operation: () => Promise<void>, ack: (response: Record<string, unknown>) => void, failure: string): void => {
  if (!muxRelayEnabled()) { ack({ error: failure }); return; }
  if (!muxOperationRateLimiter.consume(socket.id)) { ack({ error: failure, code: 'rate-limited', retryable: true }); return; }
  const queue = operationQueues.get(socket) ?? { tail: Promise.resolve(), pending: 0 };
  if (queue.pending >= MUX_MAX_PENDING_OPERATIONS) { ack({ error: failure, code: 'backpressure', retryable: true }); return; }
  queue.pending += 1;
  const next = queue.tail.then(async () => {
    try {
      if (!muxRelayEnabled()) { ack({ error: failure }); return; }
      await operation();
    } catch { ack({ error: failure }); }
    finally { queue.pending -= 1; }
  });
  queue.tail = next;
  operationQueues.set(socket, queue);
};
const validFeatures = (value: unknown): value is string[] => Array.isArray(value) && value.length <= FEATURES.size &&
  value.every((feature) => typeof feature === 'string' && FEATURES.has(feature)) && new Set(value).size === value.length;

export type BoundDeviceAuthorization = 'active' | 'inactive' | 'unavailable';

/** Distinguishes a durable denial from an unavailable authority read. */
export const boundDeviceAuthorization = async (socket: CustomSocket): Promise<BoundDeviceAuthorization> => {
  if (!socket.deviceId || !socket.accountIdentityReference || !Number.isInteger(socket.deviceTrustEpoch)) return 'inactive';
  try {
    const database = db.getDatabase();
    if (!database) return 'unavailable';
    // One round trip: the device record and the room route are read together, then checked exactly as before.
    const [record, route] = await Promise.all([
      new MongoDeviceTrustStore(database).read(socket.accountIdentityReference, socket.deviceId),
      socket.channelID && socket.userID ? routingState(socket.channelID, socket.userID) : Promise.resolve(undefined),
    ]);
    if (record?.state !== 'active' || record.trustEpoch !== socket.deviceTrustEpoch) return 'inactive';
    if (route && !routingStateBindsDevice(route, record)) return 'inactive';
    return 'active';
  } catch { return 'unavailable'; }
};

const activeBoundDevice = async (socket: CustomSocket): Promise<boolean> => {
  const authorization = await boundDeviceAuthorization(socket);
  if (authorization === 'inactive') invalidateMuxDeviceSocket(socket);
  return authorization === 'active';
};

/** Serializes ownership admission for one (room, recipient) across legacy and Mux. */
export const withRoomOwnershipLock = async <T>(roomId: string, address: string, operation: () => Promise<T>): Promise<T> => {
  const key = roomOwnerKey(roomId, address);
  const previous = roomOwnershipLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => gate);
  roomOwnershipLocks.set(key, tail);
  await previous;
  try { return await operation(); }
  finally {
    release();
    if (roomOwnershipLocks.get(key) === tail) roomOwnershipLocks.delete(key);
  }
};

const verifyMuxCarrier = async (
  socket: CustomSocket,
  carrier: ProofCarrier,
  operation: DeviceOperation,
  resource: DeviceResourceContext,
  bind: boolean,
): Promise<boolean> => {
  if (!carrier || carrier.proofOperation !== operation || carrier.proofNonce !== carrier.deviceAuthorizationProof?.nonce) return false;
  const authority = durableDeviceTrustAuthority(db.getDatabase());
  if (!authority) return false;
  try {
    const record = await authority.verify(carrier.deviceAuthorizationProof, operation, resource);
    if (socket.deviceId && (socket.deviceId !== record.deviceId || socket.accountIdentityReference !== record.accountIdentityReference)) return false;
    if (operation === 'relay:subscribe' && resource.conversationId && resource.routingAddress) {
      const roomProof = (carrier as unknown as { routingProof?: string }).routingProof;
      if (!roomProof) return false;
      await bindVerifiedRouting(resource.conversationId, resource.routingAddress, roomProof, record, carrier.deviceAuthorizationProof.expiresAt);
    }
    if (bind) {
      socket.deviceId = record.deviceId;
      socket.accountIdentityReference = record.accountIdentityReference;
      socket.deviceTrustEpoch = record.trustEpoch;
    }
    return true;
  } catch { return false; }
};

const currentSubscription = async (socket: CustomSocket, roomId: string): Promise<MuxRoomSubscription | undefined> => {
  if (!muxRelayEnabled()) return undefined;
  const subscription = socket.muxSubscriptions?.get(roomId);
  if (!subscription || subscription.expiresAt <= Date.now() || subscription.connectionGeneration !== socket.muxConnectionGeneration ||
      subscription.connectionGeneration !== socket.id || !isCurrentMuxSocket(socket) || socket.connected === false) return undefined;
  // Every durable check still has to pass; they are independent reads, so they run together (one round trip).
  const checks = await Promise.all([
    activeBoundDevice(socket),
    authorizeRoomControl(roomId, subscription.controlCapability),
    authorizeRoutingAddress(roomId, subscription.routingAddress, subscription.routingProof),
    boundRoutingDevice(roomId, subscription.routingAddress, { accountIdentityReference: socket.accountIdentityReference!, deviceId: socket.deviceId!, trustEpoch: socket.deviceTrustEpoch! }),
    currentRouteRecord(roomId, subscription.peerRoutingAddress).then(Boolean),
    channelValid(roomId).then((result) => result.valid),
  ]);
  if (checks.some((passed) => !passed)) return undefined;
  return locallyOwnsSubscription(socket, subscription) ? subscription : undefined;
};

export const muxPeerForLegacy = (roomId: string, address: string): CustomSocket | undefined => {
  for (const [peerAddress, socket] of muxRoomSockets.get(roomId) ?? []) {
    const subscription = socket.muxSubscriptions?.get(roomId);
    if (peerAddress !== address && subscription?.peerRoutingAddress === address && locallyOwnsSubscription(socket, subscription)) return socket;
  }
  return undefined;
};

/** Feature hints do not confer trust. They follow authenticated current owners
 * and reuse existing events; encrypted call admission remains client-authoritative. */
export const notifyRoomPeerFeatures = async (source: CustomSocket, roomId: string, address: string, io: MuxServer): Promise<readonly string[]> => {
  const sourceMux = source.muxSubscriptions?.get(roomId);
  const sourceCurrent = (): boolean => sourceMux ? sourceMux.routingAddress === address && locallyOwnsSubscription(source, sourceMux) : legacyRoomOwner(roomId, address, io) === source;
  if (!sourceCurrent() || !await activeBoundDevice(source)) return [];
  const peerAddress = sourceMux?.peerRoutingAddress ?? clients.getReceiverIDBySenderID(address, roomId) ?? muxPeerForLegacy(roomId, address)?.muxSubscriptions?.get(roomId)?.routingAddress;
  if (!peerAddress) return [];
  const peerMux = muxRoomOwner(roomId, peerAddress);
  const peer = peerMux ?? legacyRoomOwner(roomId, peerAddress, io);
  if (!peer) return [];
  const subscription = peerMux ? await currentSubscription(peerMux, roomId) : undefined;
  if (peerMux ? !subscription || subscription.peerRoutingAddress !== address : !await activeBoundDevice(peer)) return [];
  if (!sourceCurrent()) return [];
  const sourceFeatures = sourceMux?.protocolFeatures ?? source.protocolFeatures ?? [];
  const peerFeatures = subscription?.protocolFeatures ?? peer.protocolFeatures ?? [];
  // Each side sees an opt-in hint of the other only when it advertised that hint itself (protocolFeatures.ts).
  const features = peerFeaturesFor(sourceFeatures, peerFeatures);
  if (subscription) {
    if (!locallyOwnsSubscription(peer, subscription)) return [];
    peer.emit('mux-peer-subscription', { version: MUX_PROTOCOL_VERSION, roomId, connectionGeneration: subscription.connectionGeneration,
      subscriptionNonce: subscription.nonce, peerRoutingAddress: address, peerFeatures: features });
  } else {
    if (legacyRoomOwner(roomId, peerAddress, io) !== peer) return [];
    peer.emit('on-alice-join', { protocolFeatures: features });
  }
  return peerFeaturesFor(peerFeatures, sourceFeatures);
};

export const notifyRoomSender = async (roomId: string, address: string, id: string, status: 'accepted' | 'rejected', io?: MuxServer): Promise<void> => {
  const mux = muxRoomOwner(roomId, address);
  if (mux) {
    const subscription = await currentSubscription(mux, roomId);
    if (subscription && locallyOwnsSubscription(mux, subscription)) mux.emit('mux-delivery-status', { version: MUX_PROTOCOL_VERSION, roomId, id, status });
    return;
  }
  const legacy = io && legacyRoomOwner(roomId, address, io);
  if (legacy && await activeBoundDevice(legacy) && legacyRoomOwner(roomId, address, io!) === legacy) legacy.emit(status === 'accepted' ? 'delivered' : 'not-accepted', id);
};

/** Existing encrypted signaling: wrappers change, opaque envelopes do not. */
/**
 * K3-307: tells the other participant of a room that the sender asks for a fresh session. Content-free; nothing is
 * stored; false when the recipient is not connected (the sender asks again after its next undecryptable message).
 */
export const forwardSessionRepair = async (roomId: string, sender: string, recipient: string | undefined, io: MuxServer,
  authenticatedRequest?: AuthenticatedRepairRequest): Promise<boolean> => {
  if (!recipient || !sessionRepairForwardingEnabled()) return false;
  // K3-308 (ADR 0010): the signed request is forwarded unchanged, at both emit sites; absent stays absent.
  const signed = authenticatedRequest ? { authenticatedRequest } : {};
  const targetMux = muxRoomOwner(roomId, recipient);
  if (targetMux) {
    const subscription = await currentSubscription(targetMux, roomId);
    if (!subscription || subscription.peerRoutingAddress !== sender || !locallyOwnsSubscription(targetMux, subscription)) return false;
    targetMux.emit('mux-session-repair-requested', { version: MUX_PROTOCOL_VERSION, roomId, connectionGeneration: subscription.connectionGeneration, subscriptionNonce: subscription.nonce, ...signed });
    return true;
  }
  const legacy = legacyRoomOwner(roomId, recipient, io);
  if (!legacy || !await activeBoundDevice(legacy) || legacyRoomOwner(roomId, recipient, io) !== legacy) return false;
  legacy.emit('session-repair-requested', { roomId, ...signed });
  return true;
};

export const routeRoomSignal = async (source: CustomSocket, roomId: string, sender: string, recipient: string, envelope: WireEnvelope, io: MuxServer): Promise<boolean> => {
  const targetMux = muxRoomOwner(roomId, recipient);
  const target = targetMux ?? legacyRoomOwner(roomId, recipient, io);
  if (!target) return false;
  const sourceSubscription = source.muxSubscriptions?.get(roomId);
  // Synchronous checks first; then the sender's and receiver's durable checks run together (one round trip).
  if (sourceSubscription) {
    if (sourceSubscription.routingAddress !== sender || sourceSubscription.peerRoutingAddress !== recipient ||
        !sourceSubscription.protocolFeatures.includes('room-call-signal-v2')) return false;
  } else if (legacyRoomOwner(roomId, sender, io) !== source || !source.protocolFeatures?.includes('room-call-signal-v2')) return false;
  if (!targetMux && !target.protocolFeatures?.includes('room-call-signal-v2')) return false;
  const [sourceOk, targetSubscription, targetActive] = await Promise.all([
    sourceSubscription ? currentSubscription(source, roomId).then((current) => current === sourceSubscription) : activeBoundDevice(source),
    targetMux ? currentSubscription(targetMux, roomId) : Promise.resolve(undefined),
    targetMux ? Promise.resolve(true) : activeBoundDevice(target),
  ]);
  if (!sourceOk || !targetActive) return false;
  if (targetMux && (!targetSubscription || targetSubscription.peerRoutingAddress !== sender || !targetSubscription.protocolFeatures.includes('room-call-signal-v2'))) return false;
  // Final fencing is synchronous with emission.
  if (sourceSubscription ? !locallyOwnsSubscription(source, sourceSubscription) : legacyRoomOwner(roomId, sender, io) !== source) return false;
  if (targetSubscription) {
    if (!locallyOwnsSubscription(target, targetSubscription)) return false;
    target.emit('mux-call-signal', { version: MUX_PROTOCOL_VERSION, roomId, senderRoutingAddress: sender,
      recipientRoutingAddress: recipient, connectionGeneration: targetSubscription.connectionGeneration,
      subscriptionNonce: targetSubscription.nonce, envelope });
  } else {
    if (legacyRoomOwner(roomId, recipient, io) !== target) return false;
    target.emit('webrtc-session-description', { envelope });
  }
  return true;
};

export const wakeRoomMailbox = async (roomId: string, address: string, io: MuxServer): Promise<void> => {
  const mux = muxRoomOwner(roomId, address);
  if (mux) {
    const subscription = await currentSubscription(mux, roomId);
    if (subscription && locallyOwnsSubscription(mux, subscription)) requestMuxMailboxDelivery(mux, subscription);
    return;
  }
  const legacy = legacyRoomOwner(roomId, address, io);
  if (legacy) legacyMailboxWakeups.get(legacy)?.();
};

type MailboxBatchResult = { status: 'drained' | 'inactive' | 'batch-limit' } | { status: 'retry'; retryAt: number };

const locallyOwnsSubscription = (socket: CustomSocket, subscription: MuxRoomSubscription): boolean =>
  socket.connected !== false && socket.muxSubscriptions?.get(subscription.roomId) === subscription &&
  subscription.expiresAt > Date.now() && subscription.connectionGeneration === socket.id && isCurrentMuxSocket(socket);

const deliverMuxMailboxBatch = async (socket: CustomSocket, subscription: MuxRoomSubscription): Promise<MailboxBatchResult> => {
  for (let count = 0; count < MUX_MAX_OFFLINE_PER_MAILBOX; count += 1) {
    const current = await currentSubscription(socket, subscription.roomId);
    if (!current || current.nonce !== subscription.nonce) return { status: 'inactive' };
    const claimId = randomUUID();
    const leaseUntil = Date.now() + muxMailboxLeaseMs();
    const message = await db.claimOfflineMessage<{ id: string; timestamp: number; sender: string; envelope: WireEnvelope; mailbox: string; channel: string; claimId: string; deliveryAttempts?: number }>(
      current.routingAddress, current.roomId, new Date(leaseUntil), claimId);
    if (!message) {
      const claimedUntil = await db.offlineMessageClaimUntil(current.routingAddress, current.roomId);
      if (claimedUntil) return { status: 'retry', retryAt: claimedUntil.getTime() + MUX_MAILBOX_RETRY_MARGIN_MS };
      // A competing worker may have ACKed the head between our FIFO lookup
      // and claim CAS. If another row is now available, retry the new head
      // instead of mistaking that lost race for an empty mailbox.
      const pending = await db.countOfflineMessages({ mailbox: current.routingAddress, channel: current.roomId });
      return pending > 0
        ? { status: 'retry', retryAt: Date.now() + MUX_MAILBOX_RETRY_MARGIN_MS }
        : { status: 'drained' };
    }
    observeMailboxHead('mux', message);
    // Revocation can commit while the durable claim is in flight. Recheck at
    // the emission boundary so a stale socket cannot receive newly claimed
    // content; leaving the claim leased preserves safe retry after expiry.
    const authorized = await currentSubscription(socket, current.roomId);
    if (!authorized || authorized.nonce !== current.nonce) {
      return locallyOwnsSubscription(socket, subscription)
        ? { status: 'retry', retryAt: leaseUntil + MUX_MAILBOX_RETRY_MARGIN_MS }
        : { status: 'inactive' };
    }
    const response = await new Promise<Record<string, unknown> | undefined>((resolve) => {
      const finish = (value: Record<string, unknown> | undefined): void => { clearTimeout(timeout); socket.off('disconnect', lost); resolve(value); };
      const lost = (): void => finish(undefined);
      const timeout = setTimeout(lost, MUX_DELIVERY_ACK_MS);
      socket.once('disconnect', lost); // No answer can come any more; do not hold the chat for the full wait.
      socket.emit('mux-envelope', {
        version: MUX_PROTOCOL_VERSION, roomId: current.roomId, id: message.id, timestamp: message.timestamp,
        senderRoutingAddress: message.sender, recipientRoutingAddress: current.routingAddress, envelope: message.envelope,
        claimId: message.claimId, connectionGeneration: current.connectionGeneration, subscriptionNonce: current.nonce,
      }, (ack: unknown) => finish(ack && typeof ack === 'object' && !Array.isArray(ack) ? ack as Record<string, unknown> : undefined));
    });
    const accepted = response?.outcome === 'accepted' && response.roomId === current.roomId && response.id === message.id &&
      response.claimId === message.claimId && response.connectionGeneration === current.connectionGeneration && response.subscriptionNonce === current.nonce;
    if (response?.outcome === 'permanent-rejection' &&
        (response.reasonClass === 'authenticated-invalid' || response.reasonClass === 'unsupported-message' || response.reasonClass === 'identity-changed') &&
        response.roomId === current.roomId && response.id === message.id && response.claimId === message.claimId &&
        response.connectionGeneration === current.connectionGeneration && response.subscriptionNonce === current.nonce) {
      if (!await currentSubscription(socket, current.roomId)) {
        return locallyOwnsSubscription(socket, subscription)
          ? { status: 'retry', retryAt: leaseUntil + MUX_MAILBOX_RETRY_MARGIN_MS }
          : { status: 'inactive' };
      }
      const result = await db.rejectOfflineMessage(message.id, current.routingAddress, current.roomId, message.claimId,
        response.reasonClass as 'authenticated-invalid' | 'unsupported-message' | 'identity-changed');
      if (result === 'stale') return { status: 'retry', retryAt: leaseUntil + MUX_MAILBOX_RETRY_MARGIN_MS };
      if (result === 'rejected') {
        await notifyRoomSender(current.roomId, message.sender, message.id, 'rejected', relayServers.get(socket));
        if (response.reasonClass === 'identity-changed') socket.emit('mux-room-suspended', {
          version: MUX_PROTOCOL_VERSION, roomId: current.roomId, connectionGeneration: current.connectionGeneration, subscriptionNonce: current.nonce,
        });
      }
      continue;
    }
    if (socket.connected === false) {
      // The connection dropped before the outcome could be recorded. The device may be back already, so the message and
      // everything behind it must not wait for the lease; if it did store the message, it drops the copy as a duplicate.
      await db.releaseOfflineMessageClaim(message.id, current.routingAddress, current.roomId, message.claimId);
      return { status: 'inactive' };
    }
    if (!accepted) return { status: 'retry', retryAt: leaseUntil + MUX_MAILBOX_RETRY_MARGIN_MS };
    if (!await currentSubscription(socket, current.roomId)) {
      return locallyOwnsSubscription(socket, subscription)
        ? { status: 'retry', retryAt: leaseUntil + MUX_MAILBOX_RETRY_MARGIN_MS }
        : { status: 'inactive' };
    }
    if (!await db.ackOfflineMessage(message.id, current.routingAddress, current.roomId, message.claimId)) {
      return { status: 'retry', retryAt: leaseUntil + MUX_MAILBOX_RETRY_MARGIN_MS };
    }
    await notifyRoomSender(current.roomId, message.sender, message.id, 'accepted', relayServers.get(socket));
  }
  return { status: 'batch-limit' };
};

const scheduleMailboxPump = (key: string, pump: MailboxPump, delayMs: number): void => {
  if (pump.timer) clearTimeout(pump.timer);
  pump.timer = setTimeout(() => {
    pump.timer = undefined;
    pump.requested = true;
    startMailboxPump(key, pump);
  }, Math.max(1, delayMs));
  pump.timer.unref?.();
};

const startMailboxPump = (key: string, pump: MailboxPump): void => {
  if (pump.running) return;
  pump.running = true;
  void (async () => {
    try {
      while (pump.requested) {
        pump.requested = false;
        let result: MailboxBatchResult;
        try { result = await deliverMuxMailboxBatch(pump.socket, pump.subscription); }
        catch { result = { status: 'retry', retryAt: Date.now() + muxMailboxLeaseMs() + MUX_MAILBOX_RETRY_MARGIN_MS }; }
        if (result.status === 'retry') {
          if (pump.requested) continue;
          if (locallyOwnsSubscription(pump.socket, pump.subscription)) scheduleMailboxPump(key, pump, result.retryAt - Date.now());
          return;
        }
        if (result.status === 'batch-limit') {
          if (pump.requested) continue;
          scheduleMailboxPump(key, pump, 1);
          return;
        }
        if (result.status === 'inactive' && !pump.requested) return;
      }
    } finally {
      pump.running = false;
      if (pump.requested) startMailboxPump(key, pump);
      else if (!pump.timer && mailboxPumps.get(key) === pump) mailboxPumps.delete(key);
    }
  })();
};

const requestMuxMailboxDelivery = (socket: CustomSocket, subscription: MuxRoomSubscription): void => {
  const key = mailboxPumpKey(subscription.roomId, subscription.routingAddress);
  const pump = mailboxPumps.get(key) ?? { socket, subscription, running: false, requested: false };
  if (pump.timer) { clearTimeout(pump.timer); pump.timer = undefined; }
  pump.socket = socket;
  pump.subscription = subscription;
  pump.requested = true;
  mailboxPumps.set(key, pump);
  startMailboxPump(key, pump);
};

const cancelMailboxPump = (socket: CustomSocket, roomId: string): void => {
  const subscription = socket.muxSubscriptions?.get(roomId);
  const key = mailboxPumpKey(roomId, subscription?.routingAddress ?? '');
  const pump = mailboxPumps.get(key);
  if (!pump || pump.socket !== socket) return;
  if (pump.timer) clearTimeout(pump.timer);
  pump.timer = undefined;
  pump.requested = false;
  if (!pump.running) mailboxPumps.delete(key);
};

const currentRouteRecord = async (roomId: string, address: string): Promise<boolean> => {
  // A participant who removed this contact left a tombstone. The remaining side must still be able to open the room
  // exactly as if the other person were offline (its mail is accepted and dropped), or the removal would be announced.
  if (durableRoutingEnabled()) return !!await currentRoutingIdentity(roomId, address) || !!await routingOwnershipStore()?.removedOwner(roomId, address);
  const record = await db.findOneFromDB<{ expiresAt?: Date }>({ channel: roomId, address }, PREKEY_COLLECTION);
  return record?.expiresAt instanceof Date && record.expiresAt.getTime() > Date.now();
};
const authorizeRoutingAddress = authorizeCurrentRouting;

const removeSubscription = (socket: CustomSocket, subscription: MuxRoomSubscription): void => {
  if (socket.muxSubscriptions?.get(subscription.roomId) !== subscription) return;
  cancelMailboxPump(socket, subscription.roomId);
  socket.muxSubscriptions.delete(subscription.roomId);
  const timers = subscriptionTimers.get(socket);
  const timer = timers?.get(subscription.roomId);
  if (timer) clearTimeout(timer);
  timers?.delete(subscription.roomId);
  const roomSockets = muxRoomSockets.get(subscription.roomId);
  if (roomSockets?.get(subscription.routingAddress) === socket) roomSockets.delete(subscription.routingAddress);
  if (roomSockets?.size === 0) muxRoomSockets.delete(subscription.roomId);
};

export const invalidateMuxDeviceSocket = (socket: CustomSocket): void => {
  const subscriptions = socket.muxSubscriptions;
  if (subscriptions) for (const subscription of [...subscriptions.values()]) removeSubscription(socket, subscription);
  if (socket.accountIdentityReference && socket.deviceId) {
    const key = deviceKey(socket.accountIdentityReference, socket.deviceId);
    if (deviceSockets.get(key)?.socketId === socket.id) deviceSockets.delete(key);
  }
  socket.disconnect(true);
};

/** Ejects the revoked device's live relay socket immediately after durable revocation. */
export const revokeMuxDeviceSubscriptions = (accountIdentityReference: string, deviceId: string): void => {
  const key = deviceKey(accountIdentityReference, deviceId);
  const current = deviceSockets.get(key);
  if (!current) return;
  deviceSockets.delete(key);
  invalidateMuxDeviceSocket(current.socket);
};

/** Counts legacy and mux routes together without putting mux sockets in the legacy delivery table. */
export const muxWouldExceedChannelCapacity = (routingAddress: string, roomId: string, capacity: number): boolean => {
  if (!routingAddress || !roomId || !Number.isInteger(capacity) || capacity < 1) return true;
  const routes = new Set(Object.keys(clients.getClientsByChannel(roomId)));
  for (const address of muxRoomSockets.get(roomId)?.keys() ?? []) routes.add(address);
  return routes.size >= capacity && !routes.has(routingAddress);
};

/** Ownership is exclusive per recipient, never merely per connected socket. */
export const legacyRoomOwner = (roomId: string, address: string, io: MuxServer): CustomSocket | undefined => {
  const sid = clients.getSIDByIDs(address, roomId)?.sid;
  const owner = sid ? io.sockets.sockets.get(sid) as CustomSocket | undefined : undefined;
  if (owner && owner.connected !== false && owner.userID === address && owner.channelID === roomId) return owner;
  if (sid) clients.deleteClient(address, roomId, sid);
  return undefined;
};

export const muxRoomOwner = (roomId: string, address: string): CustomSocket | undefined => {
  const owner = muxRoomSockets.get(roomId)?.get(address);
  const subscription = owner?.muxSubscriptions?.get(roomId);
  if (owner && subscription?.routingAddress === address && locallyOwnsSubscription(owner, subscription)) return owner;
  if (owner && subscription) removeSubscription(owner, subscription);
  return undefined;
};

export const sameDeviceOwner = (owner: CustomSocket, contender: CustomSocket): boolean =>
  !!contender.deviceId && !!contender.accountIdentityReference && owner.deviceId === contender.deviceId &&
  owner.accountIdentityReference === contender.accountIdentityReference && owner.deviceTrustEpoch === contender.deviceTrustEpoch;

/** Synchronous fencing; no awaited operation may separate this from installing the replacement. */
export const releaseMuxRoomOwner = (owner: CustomSocket, roomId: string): void => {
  const subscription = owner.muxSubscriptions?.get(roomId);
  if (subscription) removeSubscription(owner, subscription);
};

const scheduleSubscriptionExpiry = (socket: CustomSocket, subscription: MuxRoomSubscription): void => {
  const timers = subscriptionTimers.get(socket) ?? new Map<string, ReturnType<typeof setTimeout>>();
  subscriptionTimers.set(socket, timers);
  const previous = timers.get(subscription.roomId);
  if (previous) clearTimeout(previous);
  const timer = setTimeout(() => {
    if (socket.muxSubscriptions?.get(subscription.roomId) === subscription && subscription.expiresAt <= Date.now()) {
      removeSubscription(socket, subscription);
    }
  }, Math.max(0, subscription.expiresAt - Date.now()));
  timer.unref?.();
  timers.set(subscription.roomId, timer);
};

/** Adds device-scoped authentication and immutable, room-scoped subscriptions to a socket. */
export const registerMultiplexedRelay = (socket: CustomSocket, io: MuxServer): void => {
  relayServers.set(socket, io);
  if (!muxRelayEnabled()) return;
  onSafe(socket, 'mux-authenticate', (payload: unknown, ack: Ack) => enqueue(socket, async () => {
    const body = payload as Record<string, unknown> | null;
    const generation = socket.id;
    if (!body || typeof body !== 'object' || Array.isArray(body) || !exactKeys(body, ['connectionGeneration', 'deviceAuthorizationProof', 'proofNonce', 'proofOperation']) ||
        body.connectionGeneration !== generation || !await verifyMuxCarrier(socket, body as unknown as ProofCarrier, 'relay:connect', { connectionGeneration: generation }, true)) {
      ack({ error: 'Relay authentication rejected.' });
      socket.disconnect(true);
      return;
    }
    if (!socket.deviceId || !socket.accountIdentityReference) {
      ack({ error: 'Relay authentication rejected.' });
      socket.disconnect(true);
      return;
    }
    const key = deviceKey(socket.accountIdentityReference, socket.deviceId);
    const previous = deviceSockets.get(key);
    deviceSockets.set(key, { socketId: socket.id, generation, socket });
    socket.muxConnectionGeneration = generation;
    socket.muxSubscriptions ??= new Map();
    if (previous && previous.socketId !== socket.id) io.sockets.sockets.get(previous.socketId)?.disconnect(true);
    ack({ version: MUX_PROTOCOL_VERSION, status: 'authenticated', connectionGeneration: generation });
  }, ack, 'Relay authentication rejected.'));

  onSafe(socket, 'mux-subscribe', (payload: unknown, ack: Ack) => enqueue(socket, async () => {
    const body = payload as Record<string, unknown> | null;
    const generation = socket.muxConnectionGeneration;
    const roomId = body?.roomId;
    const routingAddress = body?.routingAddress;
    const peerRoutingAddress = body?.peerRoutingAddress;
    const resource: DeviceResourceContext = {
      conversationId: roomId as string,
      routingAddress: routingAddress as string,
      peerRoutingAddress: peerRoutingAddress as string,
      connectionGeneration: generation,
    };
    const reject = (): void => ack({ error: 'Room subscription rejected.' });
    if (!generation || generation !== socket.id || !body || typeof body !== 'object' || Array.isArray(body) ||
        !exactKeys(body, ['connectionGeneration', 'controlCapability', 'deviceAuthorizationProof', 'peerRoutingAddress', 'proofNonce', 'proofOperation', 'protocolFeatures', 'roomId', 'routingAddress', 'routingProof', 'version']) ||
        body.version !== MUX_PROTOCOL_VERSION || body.connectionGeneration !== generation || !isValidRoomId(roomId) ||
        !isValidRoomId(routingAddress) || !isValidRoomId(peerRoutingAddress) || routingAddress === peerRoutingAddress || !isValidControlCapability(body.controlCapability) ||
        typeof body.routingProof !== 'string' || !validFeatures(body.protocolFeatures) || !await activeBoundDevice(socket) || !isCurrentMuxSocket(socket)) {
      reject();
      return;
    }
    if (!await authorizeRoomControl(roomId, body.controlCapability) ||
        !await authorizeRoutingAddress(roomId, routingAddress, body.routingProof) ||
        !await currentRouteRecord(roomId, peerRoutingAddress)) {
      reject();
      return;
    }
    const { valid } = await channelValid(roomId);
    if (!valid) { reject(); return; }
    const subscriptions = socket.muxSubscriptions ??= new Map();
    if (!subscriptions.has(roomId) && subscriptions.size >= MUX_MAX_ROOM_SUBSCRIPTIONS) { reject(); return; }
    if (!await verifyMuxCarrier(socket, body as unknown as ProofCarrier, 'relay:subscribe', resource, false) || !await activeBoundDevice(socket) ||
        !isCurrentMuxSocket(socket) || socket.connected === false || socket.muxConnectionGeneration !== generation) {
      reject();
      return;
    }
    const admission = await withRoomOwnershipLock(roomId, routingAddress, async () => {
      if (!await authorizeRoomControl(roomId, body.controlCapability as string) ||
          !await authorizeRoutingAddress(roomId, routingAddress, body.routingProof as string) ||
          !await currentRouteRecord(roomId, peerRoutingAddress) || !(await channelValid(roomId)).valid) return { error: true as const };
      const owners = new Set<CustomSocket>();
      const currentLegacy = legacyRoomOwner(roomId, routingAddress, io);
      const currentMux = muxRoomOwner(roomId, routingAddress);
      if (currentLegacy) owners.add(currentLegacy);
      if (currentMux) owners.add(currentMux);
      for (const owner of owners) {
        if (owner === socket) continue;
        const authorization = await boundDeviceAuthorization(owner);
        if (authorization === 'unavailable') return { error: true as const };
        if (authorization === 'inactive') {
          const wasMuxOwner = !!owner.muxSubscriptions?.size;
          if (muxRoomOwner(roomId, routingAddress) === owner) invalidateMuxDeviceSocket(owner);
          if (clients.getSIDByIDs(routingAddress, roomId)?.sid === owner.id) clients.deleteClient(routingAddress, roomId, owner.id);
          if (!wasMuxOwner) owner.disconnect(true);
          continue;
        }
        if (!sameDeviceOwner(owner, socket)) return { error: true as const };
      }
      if (!isCurrentMuxSocket(socket) || socket.connected === false || socket.muxConnectionGeneration !== generation ||
          !await activeBoundDevice(socket) || muxWouldExceedChannelCapacity(routingAddress, roomId, 2)) return { error: true as const };
      const currentSubscriptions = socket.muxSubscriptions ??= new Map();
      if (!currentSubscriptions.has(roomId) && currentSubscriptions.size >= MUX_MAX_ROOM_SUBSCRIPTIONS) return { error: true as const };
      const proof = body.deviceAuthorizationProof as DeviceAuthorizationProof;
      const next: MuxRoomSubscription = Object.freeze({
        version: MUX_PROTOCOL_VERSION,
        roomId,
        routingAddress,
        peerRoutingAddress,
        connectionGeneration: generation,
        nonce: proof.nonce,
        expiresAt: Math.min(proof.expiresAt, Date.now() + MUX_SUBSCRIPTION_LEASE_MS),
        controlCapability: body.controlCapability as string,
        routingProof: body.routingProof as string,
        protocolFeatures: Object.freeze([...(body.protocolFeatures as string[])]),
      });
      // No await separates incumbent fencing from installing the new owner.
      const oldLegacy = legacyRoomOwner(roomId, routingAddress, io);
      const oldMux = muxRoomOwner(roomId, routingAddress);
      if (oldLegacy) clients.deleteClient(routingAddress, roomId, oldLegacy.id);
      if (oldMux && oldMux !== socket) releaseMuxRoomOwner(oldMux, roomId);
      const previous = currentSubscriptions.get(roomId);
      if (previous) removeSubscription(socket, previous);
      currentSubscriptions.set(roomId, next);
      const roomSockets = muxRoomSockets.get(roomId) ?? new Map<string, CustomSocket>();
      muxRoomSockets.set(roomId, roomSockets);
      roomSockets.set(routingAddress, socket);
      scheduleSubscriptionExpiry(socket, next);
      return { next, oldLegacy, oldMux };
    });
    if ('error' in admission) { reject(); return; }
    if (admission.oldLegacy) admission.oldLegacy.disconnect(true);
    if (admission.oldMux && admission.oldMux !== socket) admission.oldMux.disconnect(true);
    const peerFeatures = await notifyRoomPeerFeatures(socket, roomId, routingAddress, io);
    if (!locallyOwnsSubscription(socket, admission.next)) { reject(); return; }
    ack({ version: MUX_PROTOCOL_VERSION, status: 'subscribed', roomId, connectionGeneration: generation,
      subscriptionNonce: admission.next.nonce, expiresAt: admission.next.expiresAt, peerFeatures });
    if (socket.accountIdentityReference && socket.deviceId && socket.deviceTrustEpoch) {
      recordAdmittedPushRoute(db.getDatabase(), { account: socket.accountIdentityReference, device: socket.deviceId, epoch: socket.deviceTrustEpoch,
        room: roomId, address: routingAddress, control: body.controlCapability as string, routingProof: body.routingProof as string,
        current: () => locallyOwnsSubscription(socket, admission.next) });
    } else diagnose('push_route_capture_skipped', { reason: 'no-device-auth', transport: 'mux' });
  }, ack, 'Room subscription rejected.'));

  onSafe(socket, 'mux-unsubscribe', (payload: unknown, ack: Ack) => enqueue(socket, async () => {
    const body = payload as Record<string, unknown> | null;
    const roomId = body?.roomId;
    const subscription = typeof roomId === 'string' ? socket.muxSubscriptions?.get(roomId) : undefined;
    if (!body || typeof body !== 'object' || Array.isArray(body) || !exactKeys(body, ['connectionGeneration', 'roomId', 'subscriptionNonce']) ||
        !subscription || body.connectionGeneration !== socket.muxConnectionGeneration || body.connectionGeneration !== socket.id ||
        body.subscriptionNonce !== subscription.nonce || !await activeBoundDevice(socket) || !isCurrentMuxSocket(socket)) {
      ack({ error: 'Room unsubscribe rejected.' });
      return;
    }
    removeSubscription(socket, subscription);
    ack({ status: 'unsubscribed', roomId, connectionGeneration: socket.id });
  }, ack, 'Room unsubscribe rejected.'));

  onSafe(socket, 'mux-send-message', (payload: unknown, ack: Ack) => enqueue(socket, async () => {
    const body = payload as Record<string, unknown> | null;
    const roomId = body?.roomId;
    const subscription = typeof roomId === 'string' ? await currentSubscription(socket, roomId) : undefined;
    const reject = (): void => ack({ error: 'Multiplexed message rejected.' });
    if (!muxRelayEnabled() || !body || typeof body !== 'object' || Array.isArray(body) ||
        !exactKeys(body, ['deviceAuthorizationProof', 'envelope', 'proofNonce', 'proofOperation', 'roomId', 'version']) || body.version !== MUX_PROTOCOL_VERSION ||
        !subscription || !subscription.protocolFeatures.includes('room-message-v1') || !socket.muxConnectionGeneration ||
        !body.envelope || typeof body.envelope !== 'object' || Array.isArray(body.envelope) || !Number.isSafeInteger((body.envelope as WireEnvelope).version) ||
        typeof (body.envelope as WireEnvelope).strategy !== 'string' || !('data' in (body.envelope as object)) ||
        Buffer.byteLength(JSON.stringify(body.envelope)) > MUX_MAX_ENVELOPE_BYTES) {
      reject();
      return;
    }
    const resource: DeviceResourceContext = {
      conversationId: subscription.roomId,
      routingAddress: subscription.routingAddress,
      peerRoutingAddress: subscription.peerRoutingAddress,
      connectionGeneration: subscription.connectionGeneration,
    };
    if (!await verifyMuxCarrier(socket, body as unknown as ProofCarrier, 'relay:message', resource, false) ||
        !await currentSubscription(socket, subscription.roomId)) {
      reject();
      return;
    }
    const timestamp = Date.now();
    const id = randomUUID();
    try {
      db.cleanupExpiredOfflineMessages();
      if (process.env.NODE_ENV === 'production' && !db.persistentStorageReady()) throw new Error('OFFLINE_DELIVERY_UNAVAILABLE');
      const stored = await storeRoomEnvelope({
        id,
        channel: subscription.roomId,
        mailbox: subscription.peerRoutingAddress,
        sender: subscription.routingAddress,
        envelope: body.envelope as WireEnvelope,
        state: 'active',
        timestamp,
        expiresAt: new Date(timestamp + MUX_OFFLINE_TTL_MS),
      });
      if (stored.state === 'rejected') {
        await notifyRoomSender(subscription.roomId, subscription.routingAddress, stored.id as string, 'rejected', io);
        ack({ id: stored.id, timestamp: stored.timestamp, terminalRejection: true });
        return;
      }
      ack({ version: MUX_PROTOCOL_VERSION, status: 'stored', id: stored.id, timestamp: stored.timestamp });
      if (!stored.discarded) await wakeRoomMailbox(subscription.roomId, subscription.peerRoutingAddress, io);
    } catch {
      reject();
    }
  }, ack, 'Multiplexed message rejected.'));

  onSafe(socket, 'mux-send-signal', (payload: unknown, ack: Ack) => enqueue(socket, async () => {
    const body = payload as Record<string, unknown> | null;
    const roomId = body?.roomId;
    const subscription = typeof roomId === 'string' ? await currentSubscription(socket, roomId) : undefined;
    const reject = (): void => ack({ error: 'Multiplexed call signal rejected.' });
    const envelope = body?.envelope as WireEnvelope | undefined;
    if (!muxRelayEnabled() || !body || typeof body !== 'object' || Array.isArray(body) ||
        !exactKeys(body, ['deviceAuthorizationProof', 'envelope', 'proofNonce', 'proofOperation', 'roomId', 'version']) || body.version !== MUX_PROTOCOL_VERSION ||
        body.proofOperation !== 'relay:signal' || !subscription || !subscription.protocolFeatures.includes('room-call-signal-v2') ||
        !envelope || typeof envelope !== 'object' || Array.isArray(envelope) || !Number.isSafeInteger(envelope.version) || envelope.version < 1 || envelope.version > 16 ||
        typeof envelope.strategy !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(envelope.strategy) || envelope.data === undefined || envelope.data === null ||
        Buffer.byteLength(JSON.stringify(envelope)) > MUX_MAX_ENVELOPE_BYTES || !socket.muxConnectionGeneration) {
      reject();
      return;
    }
    const resource: DeviceResourceContext = {
      conversationId: subscription.roomId,
      routingAddress: subscription.routingAddress,
      peerRoutingAddress: subscription.peerRoutingAddress,
      connectionGeneration: subscription.connectionGeneration,
    };
    if (!await verifyMuxCarrier(socket, body as unknown as ProofCarrier, 'relay:signal', resource, false) ||
        !await currentSubscription(socket, subscription.roomId)) {
      reject();
      return;
    }
    if (!await routeRoomSignal(socket, subscription.roomId, subscription.routingAddress, subscription.peerRoutingAddress, envelope, io)) { reject(); return; }
    ack({ version: MUX_PROTOCOL_VERSION, status: 'routed', roomId: subscription.roomId });
  }, ack, 'Multiplexed call signal rejected.'));

  // Content-free incoming-call wake-up over the multiplexed relay. The recipient is this room's subscribed peer, never a
  // client-supplied address. Same uniform answer and fire-and-forget push as the legacy `call-wake` event.
  onSafe(socket, 'mux-call-wake', (payload: unknown, ack: Ack) => enqueue(socket, async () => {
    const body = payload as Record<string, unknown> | null;
    const roomId = body?.roomId;
    const subscription = typeof roomId === 'string' ? await currentSubscription(socket, roomId) : undefined;
    const reject = (): void => ack({ error: 'Multiplexed call wake rejected.' });
    const kind = body?.kind;
    if (!muxRelayEnabled() || !body || typeof body !== 'object' || Array.isArray(body) ||
        !exactKeys(body, ['deviceAuthorizationProof', 'kind', 'proofNonce', 'proofOperation', 'roomId', 'version', 'wakeId']) || body.version !== MUX_PROTOCOL_VERSION ||
        body.proofOperation !== 'relay:signal' || (kind !== 'ring' && kind !== 'cancel') || !validWakeId(body.wakeId) || !subscription ||
        !socket.muxConnectionGeneration || !socket.accountIdentityReference || !socket.deviceId) { reject(); return; }
    const resource: DeviceResourceContext = { conversationId: subscription.roomId, routingAddress: subscription.routingAddress,
      peerRoutingAddress: subscription.peerRoutingAddress, connectionGeneration: subscription.connectionGeneration };
    if (!await verifyMuxCarrier(socket, body as unknown as ProofCarrier, 'relay:signal', resource, false) || !await currentSubscription(socket, subscription.roomId)) { reject(); return; }
    const present = !!(legacyRoomOwner(subscription.roomId, subscription.peerRoutingAddress, io) ?? muxRoomOwner(subscription.roomId, subscription.peerRoutingAddress));
    ack({ version: MUX_PROTOCOL_VERSION, status: 'accepted', roomId: subscription.roomId, peer: present ? 'present' : 'absent' });
    if (kind === 'ring') countEvent('call_wake_requested');
    requestCallWake(db.getDatabase(), { room: subscription.roomId, recipient: subscription.peerRoutingAddress, callerAccount: socket.accountIdentityReference,
      callerDevice: socket.deviceId, wakeId: body.wakeId as string, kind });
  }, ack, 'Multiplexed call wake rejected.'));

  // Optional TURN for a call in a subscribed room; same proof and subscription checks as mux-call-wake.
  onSafe(socket, 'mux-call-relay-credentials', (payload: unknown, ack: Ack) => enqueue(socket, async () => {
    const body = payload as Record<string, unknown> | null;
    const roomId = body?.roomId;
    const subscription = typeof roomId === 'string' ? await currentSubscription(socket, roomId) : undefined;
    const reject = (): void => ack({ error: 'Multiplexed call relay rejected.' });
    if (!muxRelayEnabled() || !body || typeof body !== 'object' || Array.isArray(body) ||
        !exactKeys(body, ['deviceAuthorizationProof', 'proofNonce', 'proofOperation', 'roomId', 'version']) || body.version !== MUX_PROTOCOL_VERSION ||
        body.proofOperation !== 'relay:signal' || !subscription || !socket.muxConnectionGeneration) { reject(); return; }
    const resource: DeviceResourceContext = { conversationId: subscription.roomId, routingAddress: subscription.routingAddress,
      peerRoutingAddress: subscription.peerRoutingAddress, connectionGeneration: subscription.connectionGeneration };
    if (!await verifyMuxCarrier(socket, body as unknown as ProofCarrier, 'relay:signal', resource, false) || !await currentSubscription(socket, subscription.roomId)) { reject(); return; }
    const iceServers = await mintCallRelayCredentials();
    if (iceServers.length) countEvent('call_relay_credentials_issued');
    ack({ version: MUX_PROTOCOL_VERSION, status: 'ok', roomId: subscription.roomId, iceServers, ttlSeconds: CALL_RELAY_TTL_SECONDS });
  }, ack, 'Multiplexed call relay rejected.'));

  // K3-307: content-free session repair request for a subscribed room; same proof and subscription checks.
  onSafe(socket, 'mux-session-repair-request', (payload: unknown, ack: Ack) => enqueue(socket, async () => {
    const body = payload as Record<string, unknown> | null;
    const roomId = body?.roomId;
    const subscription = typeof roomId === 'string' ? await currentSubscription(socket, roomId) : undefined;
    const reject = (): void => ack({ error: 'Multiplexed session repair rejected.' });
    if (!muxRelayEnabled() || !body || typeof body !== 'object' || Array.isArray(body) ||
        !(exactKeys(body, [...MUX_REPAIR_KEYS]) || exactKeys(body, [...MUX_REPAIR_KEYS, 'authenticatedRequest'])) ||
        parseAuthenticatedRepairRequest(body.authenticatedRequest) === null || body.version !== MUX_PROTOCOL_VERSION ||
        body.proofOperation !== 'relay:signal' || !subscription || !socket.muxConnectionGeneration) { reject(); return; }
    const resource: DeviceResourceContext = { conversationId: subscription.roomId, routingAddress: subscription.routingAddress,
      peerRoutingAddress: subscription.peerRoutingAddress, connectionGeneration: subscription.connectionGeneration };
    if (!await verifyMuxCarrier(socket, body as unknown as ProofCarrier, 'relay:signal', resource, false) || !await currentSubscription(socket, subscription.roomId)) { reject(); return; }
    if (!sessionRepairForwardingEnabled()) { ack({ version: MUX_PROTOCOL_VERSION, status: 'ok', roomId: subscription.roomId, forwarded: false }); return; }
    if (!sessionRepairLimiter.allow(subscription.roomId, subscription.routingAddress)) { ack({ error: 'Rate limit exceeded.' }); return; }
    const forwarded = await forwardSessionRepair(subscription.roomId, subscription.routingAddress, subscription.peerRoutingAddress, io,
      parseAuthenticatedRepairRequest(body.authenticatedRequest) ?? undefined);
    ack({ version: MUX_PROTOCOL_VERSION, status: 'ok', roomId: subscription.roomId, forwarded });
  }, ack, 'Multiplexed session repair rejected.'));

  onSafe(socket, 'mux-mailbox-replay', (payload: unknown, ack: Ack) => enqueue(socket, async () => {
    const body = payload as Record<string, unknown> | null;
    const roomId = body?.roomId;
    const subscription = typeof roomId === 'string' ? await currentSubscription(socket, roomId) : undefined;
    if (!muxRelayEnabled() || !body || typeof body !== 'object' || Array.isArray(body) ||
        !exactKeys(body, ['connectionGeneration', 'roomId', 'subscriptionNonce', 'version']) || body.version !== MUX_PROTOCOL_VERSION || !subscription ||
        body.connectionGeneration !== subscription.connectionGeneration || body.subscriptionNonce !== subscription.nonce || !subscription.protocolFeatures.includes('room-message-v1')) {
      ack({ error: 'Multiplexed mailbox replay rejected.' });
      return;
    }
    ack({ version: MUX_PROTOCOL_VERSION, status: 'accepted', roomId });
    requestMuxMailboxDelivery(socket, subscription);
  }, ack, 'Multiplexed mailbox replay rejected.'));

  socket.on('disconnect', () => {
    muxOperationRateLimiter.reset(socket.id);
    const subscriptions = socket.muxSubscriptions;
    if (subscriptions) for (const subscription of subscriptions.values()) removeSubscription(socket, subscription);
    const timers = subscriptionTimers.get(socket);
    if (timers) for (const timer of timers.values()) clearTimeout(timer);
    timers?.clear();
    if (socket.accountIdentityReference && socket.deviceId) {
      const key = deviceKey(socket.accountIdentityReference, socket.deviceId);
      if (deviceSockets.get(key)?.socketId === socket.id) deviceSockets.delete(key);
    }
    socket.muxConnectionGeneration = undefined;
  });
};

// Imported lazily through this local helper to avoid a listeners <-> mux module cycle.
const channelValid = async (roomId: string): Promise<{ valid: boolean }> => {
  const room = await db.findOneFromDB<{ deleted?: boolean; expired?: boolean }>({ hash: roomId }, LINK_COLLECTION);
  return { valid: !!room && !room.deleted && !room.expired };
};

// Exposed for unit tests; IDs and capabilities are never logged.
export const testOnlyResetMuxDeviceRegistry = (): void => {
  deviceSockets.clear(); muxRoomSockets.clear();
  for (const pump of mailboxPumps.values()) if (pump.timer) clearTimeout(pump.timer);
  mailboxPumps.clear();
};
export const testOnlyFreshSubscriptionNonce = (): string => randomUUID();
