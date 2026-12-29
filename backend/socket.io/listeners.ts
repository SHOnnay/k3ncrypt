import { admitDeviceSocket, controlEventLimiter, deliveryAckLimiter } from './socketLimits';
import { STORAGE_FULL_MESSAGE, StorageFullError } from '../db/storageCaps';
import { onSafe, type Ack } from './safeAck';
import { recordAdmittedPushRoute } from '../push/privateWake';
import { requestCallWake, validWakeId } from '../push/callWake';
import { diagnose } from '../operations/eventCounters';
import { countEvent, countJoinRejection } from '../operations/metrics';
import { randomUUID } from 'crypto';
import getClientInstance from "./clients";
import channelValid from "../api/chatHash/utils/validateChannel";
import { socketEmit, SOCKET_TOPIC, CustomSocket, WireEnvelope } from "./index";
import { RateLimiter } from "./rateLimiter";
import { authorizeRoomControl, isValidControlCapability, isValidRoomId } from '../security/controlCapability';
import db, { type OfflineRejectionReason } from '../db';
import { authorizeCurrentRouting, bindVerifiedRouting, durableRoutingEnabled, routingState, routingStateBindsDevice } from '../security/routingOwnership';
import { durableDeviceTrustAuthority } from '../security/durableDeviceTrust';
import type { DeviceAuthorizationProof, DeviceOperation } from '../security/deviceTrust';
import { forwardSessionRepair, routeRoomSignal, notifyRoomPeerFeatures, registerLegacyMailboxWakeup, wakeRoomMailbox, notifyRoomSender, muxPeerForLegacy, legacyRoomOwner, muxRoomOwner, releaseMuxRoomOwner, sameDeviceOwner, muxRelayEnabled, muxWouldExceedChannelCapacity, registerMultiplexedRelay, boundDeviceAuthorization, withRoomOwnershipLock, invalidateMuxDeviceSocket } from './multiplexed';

import { roomEnvelopeDedupeKey, storeRoomEnvelope } from './roomEnvelopeStore';
import { observeMailboxHead } from './mailboxHeadDiagnostics';
import { CALL_RELAY_TTL_SECONDS, mintCallRelayCredentials } from './callRelayCredentials';
import { parseAuthenticatedRepairRequest, sessionRepairForwardingEnabled, sessionRepairLimiter } from './sessionRepair';
import { SUPPORTED_PROTOCOL_FEATURES } from './protocolFeatures';

const LEGACY_REPAIR_KEYS = ['version', 'deviceAuthorizationProof', 'proofNonce', 'proofOperation'] as const;

const clients = getClientInstance();
const socketIsDisconnected = (socket: CustomSocket): boolean => socket.connected === false;

/** Generous enough for SDP/ICE candidates and chat text, but bounds abusive payloads. */
export const MAX_ENVELOPE_BYTES = 32 * 1024;
export const MAX_OFFLINE_PER_MAILBOX = 64;
export const OFFLINE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const OFFLINE_LEASE_MS = 30 * 1000;
const OFFLINE_REPLAY_ACK_MS = 10 * 1000;
const LIVE_DELIVERY_ACK_MS = 5 * 1000;
/** Burst of 40 messages, refilling at 10/s — plenty for normal signaling/chat traffic. */
const rateLimiter = new RateLimiter({ capacity: 40, refillPerSecond: 10 });

type RecipientOutcome = { accepted?: unknown; outcome?: unknown; reasonClass?: unknown };
const permanentReason = (value: unknown): value is OfflineRejectionReason =>
  value === 'authenticated-invalid' || value === 'unsupported-message' || value === 'identity-changed';
const acceptedOutcome = (value: RecipientOutcome | undefined): boolean => value?.accepted === true || value?.outcome === 'accepted';
const traceDelivery = (stage: string, reached: boolean): void => {
  if (process.env.NODE_ENV !== 'production' && process.env.K3NCRYPT_TEST_ONLY_DIAGNOSTICS === 'true') console.info(`delivery-stage ${stage}=${reached}`);
};
const traceMessageRelay = (stage: string, roomId: string, relayId: string, state: string, actor?: { userId?: string; deviceId?: string; recipientRoutingId?: string }): void => {
  if (process.env.NODE_ENV !== 'production' && process.env.K3NCRYPT_TEST_ONLY_DIAGNOSTICS === 'true') {
    console.log(`message-relay room=${roomId} relay=${relayId} stage=${stage} state=${state}${actor?.userId ? ` user=${actor.userId}` : ''}${actor?.deviceId ? ` device=${actor.deviceId}` : ''}${actor?.recipientRoutingId ? ` recipient=${actor.recipientRoutingId}` : ''}`);
  }
};
const traceCallRelay = (stage: 'signal-received' | 'signal-authorized' | 'recipient-found' | 'forward-attempted' | 'forward-socket-present', reached: boolean): void => {
  if (process.env.NODE_ENV !== 'production' && process.env.K3NCRYPT_TEST_ONLY_DIAGNOSTICS === 'true') console.info(`call-relay-stage ${stage}=${reached}`);
};
export const authorizeRoutingAddress = authorizeCurrentRouting;

const isPayloadTooLarge = (payload: unknown): boolean => {
  try {
    return Buffer.byteLength(JSON.stringify(payload ?? {})) > MAX_ENVELOPE_BYTES;
  } catch {
    return true;
  }
};

const exactKeys = (value: Record<string, unknown>, expected: string[]): boolean =>
  Object.keys(value).sort().join('\0') === [...expected].sort().join('\0');

export const isValidWireEnvelope = (value: unknown): value is WireEnvelope => {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !exactKeys(value as Record<string, unknown>, ['version', 'strategy', 'data'])) {
    return false;
  }
  const envelope = value as WireEnvelope;
  return Number.isInteger(envelope.version) && envelope.version >= 1 && envelope.version <= 16 &&
    typeof envelope.strategy === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(envelope.strategy) &&
    envelope.data !== undefined && envelope.data !== null;
};

export const parseProtocolFeatures = (value: unknown): string[] | undefined => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > SUPPORTED_PROTOCOL_FEATURES.size ||
      value.some((feature) => typeof feature !== 'string' || !SUPPORTED_PROTOCOL_FEATURES.has(feature)) ||
      new Set(value).size !== value.length) return undefined;
  return value as string[];
};

type ProofCarrier = { deviceAuthorizationProof: DeviceAuthorizationProof; proofNonce: string; proofOperation?: DeviceOperation };
const validCarrier = (value: unknown): value is ProofCarrier => !!value && typeof value === 'object' &&
  !!(value as ProofCarrier).deviceAuthorizationProof && typeof (value as ProofCarrier).proofNonce === 'string' &&
  (value as ProofCarrier).proofNonce === (value as ProofCarrier).deviceAuthorizationProof.nonce;
const validEnvelopePayload = (payload: unknown): payload is { envelope: WireEnvelope; recipientRoutingId?: string } & ProofCarrier =>
  !!payload && typeof payload === 'object' && !Array.isArray(payload) &&
  (exactKeys(payload as Record<string, unknown>, ['envelope', 'deviceAuthorizationProof', 'proofNonce', 'proofOperation']) || exactKeys(payload as Record<string, unknown>, ['envelope', 'recipientRoutingId', 'deviceAuthorizationProof', 'proofNonce', 'proofOperation'])) &&
  isValidWireEnvelope((payload as { envelope?: unknown }).envelope) &&
  ((payload as { recipientRoutingId?: unknown }).recipientRoutingId === undefined || isValidRoomId((payload as { recipientRoutingId?: unknown }).recipientRoutingId)) && validCarrier(payload) && typeof (payload as ProofCarrier).proofOperation === 'string';

const verifyCarrier = async (socket: CustomSocket, carrier: ProofCarrier, operation: DeviceOperation, bind = false, routing?: { channel: string; address: string; proof: string }): Promise<boolean> => {
  const authority = durableDeviceTrustAuthority(db.getDatabase());
  if (!authority) return false;
  try {
    // Without a routing bind, the room route is read together with the proof check (one round trip), then checked as before.
    const routeCheck = !routing && socket.channelID && socket.userID ? routingState(socket.channelID, socket.userID) : undefined;
    const [record, route] = await Promise.all([authority.verify(carrier.deviceAuthorizationProof, operation), routeCheck]);
    if (record.deviceId !== carrier.deviceAuthorizationProof.deviceId ||
        (socket.deviceId && socket.deviceId !== record.deviceId) ||
        (socket.accountIdentityReference && socket.accountIdentityReference !== record.accountIdentityReference)) return false;
    if (routing) {
      if (durableRoutingEnabled() && carrier.deviceAuthorizationProof.resource?.conversationId !== routing.channel) return false;
      await bindVerifiedRouting(routing.channel, routing.address, routing.proof, record, carrier.deviceAuthorizationProof.expiresAt);
    } else if (route && !routingStateBindsDevice(route, record)) return false;
    if (bind) { socket.deviceId = record.deviceId; socket.accountIdentityReference = record.accountIdentityReference; socket.deviceTrustEpoch = record.trustEpoch; }
    return true;
  } catch { return false; }
};

const currentLegacyOwner = (socket: CustomSocket): boolean => socket.connected !== false && !!socket.userID && !!socket.channelID &&
  clients.getSIDByIDs(socket.userID, socket.channelID)?.sid === socket.id;

const activeBoundDevice = async (socket: CustomSocket): Promise<boolean> => {
  const authorization = await boundDeviceAuthorization(socket);
  if (authorization === 'inactive') {
    if (socket.userID && socket.channelID) clients.deleteClient(socket.userID, socket.channelID, socket.id);
    socket.disconnect(true);
  }
  return authorization === 'active';
};

const assertReplayOwnerAuthorized = async (socket: CustomSocket): Promise<boolean> => {
  const authorization = await boundDeviceAuthorization(socket);
  if (authorization === 'inactive') {
    if (socket.userID && socket.channelID) clients.deleteClient(socket.userID, socket.channelID, socket.id);
    socket.disconnect(true);
    return false;
  }
  if (authorization === 'unavailable') throw new Error('Replay authorization is temporarily unavailable.');
  return true;
};

const retainUndeliveredEnvelope = async (
  channel: string,
  mailbox: string,
  sender: string,
  envelope: WireEnvelope,
  id: string,
  timestamp: number,
  senderDevice?: string,
): Promise<{ id: string; timestamp: number; terminalRejection?: true; discarded?: true }> => {
  if (process.env.NODE_ENV === 'production' && !db.persistentStorageReady()) throw new Error('OFFLINE_DELIVERY_UNAVAILABLE');
  db.cleanupExpiredOfflineMessages();
  const stored = await storeRoomEnvelope({
    id,
    dedupeKey: roomEnvelopeDedupeKey(channel, mailbox, sender, envelope),
    channel,
    mailbox,
    sender,
    envelope,
    state: 'active',
    timestamp,
    expiresAt: new Date(timestamp + OFFLINE_TTL_MS),
    ...(senderDevice ? { senderDevice } : {}),
  });
  if (stored.discarded) return { id, timestamp, discarded: true };
  if (stored.state === 'rejected') return { id: stored.id as string, timestamp: stored.timestamp as number, terminalRejection: true };
  if (await db.countOfflineMessages({ channel, mailbox }) > MAX_OFFLINE_PER_MAILBOX) {
    await db.ackOfflineMessage(stored.id, mailbox, channel);
    throw new Error('MAILBOX_QUOTA');
  }
  return { id: stored.id, timestamp: stored.timestamp };
};

const deliverOffline = async (socket: CustomSocket, io): Promise<void> => {
  if (!socket.userID || !socket.channelID) return;
  db.cleanupExpiredOfflineMessages();
  for (let count = 0; count < MAX_OFFLINE_PER_MAILBOX; count += 1) {
    if (!currentLegacyOwner(socket) || !await assertReplayOwnerAuthorized(socket) || !currentLegacyOwner(socket)) return;
    const claimId = randomUUID();
    const message = await db.claimOfflineMessage<{ id: string; timestamp: number; sender: string; envelope: WireEnvelope; mailbox: string; channel: string; claimId: string; deliveryAttempts?: number }>(
      socket.userID, socket.channelID, new Date(Date.now() + OFFLINE_LEASE_MS), claimId);
    if (!message) return;
    observeMailboxHead('legacy', message);
    if (!currentLegacyOwner(socket) || !await assertReplayOwnerAuthorized(socket) || !currentLegacyOwner(socket)) return;
    traceMessageRelay('mailbox-replay-claimed', socket.channelID, message.id, 'claimed', { userId: socket.userID });
    const outcome = await new Promise<RecipientOutcome | undefined>((resolve) => {
      const timeout = setTimeout(() => resolve({ outcome: 'retryable' }), OFFLINE_REPLAY_ACK_MS);
      socket.emit(SOCKET_TOPIC.CHAT_MESSAGE, { id: message.id, timestamp: message.timestamp, sender: message.sender, envelope: message.envelope, claimId: message.claimId }, (response?: RecipientOutcome) => {
        clearTimeout(timeout);
        resolve(response);
      });
    });
    const accepted = acceptedOutcome(outcome);
    traceMessageRelay('recipient-acceptance-result', socket.channelID, message.id, accepted ? 'accepted' : 'pending', { userId: socket.userID, deviceId: socket.deviceId });
    traceDelivery('mailbox-replay-accepted', accepted);
    if (outcome?.outcome === 'permanent-rejection' && permanentReason(outcome.reasonClass)) {
      if (!currentLegacyOwner(socket) || !await assertReplayOwnerAuthorized(socket) || !currentLegacyOwner(socket)) return;
      const terminal = await db.rejectOfflineMessage(message.id, socket.userID, socket.channelID, message.claimId, outcome.reasonClass);
      if (terminal === 'stale') return;
      if (terminal === 'rejected') {
        await notifyRoomSender(socket.channelID, message.sender, message.id, 'rejected', io);
      }
      // A valid terminal transition frees this slot so the next row proceeds.
      continue;
    }
    if (!accepted || !currentLegacyOwner(socket) || !await assertReplayOwnerAuthorized(socket) || !currentLegacyOwner(socket)) return;
    const removed = await db.ackOfflineMessage(message.id, socket.userID, socket.channelID, message.claimId);
    if (!removed) return;
    traceMessageRelay('mailbox-removed-after-recipient-acceptance', socket.channelID, message.id, 'durably-acked', { userId: socket.userID, deviceId: socket.deviceId });
    await notifyRoomSender(socket.channelID, message.sender, message.id, 'accepted', io);
    traceDelivery('mailbox-deleted-after-ack', true);
  }
};

/**
 * Resolves the socket id of "the other participant" in `socket`'s channel,
 * using the identity bound to the socket at `chat-join` time — never a
 * client-supplied `sender`/`channel` field. This is what makes the relay
 * "opaque and bound to the socket/room": a connected client can only ever
 * act as itself, and only within the room it actually joined.
 */
const findPeerSid = (socket: CustomSocket): string | undefined => {
  if (!socket.userID || !socket.channelID) {
    return undefined;
  }
  const receiverId = clients.getReceiverIDBySenderID(socket.userID, socket.channelID);
  return receiverId ? clients.getSIDByIDs(receiverId, socket.channelID)?.sid : undefined;
};

const connectionListener = (socket: CustomSocket, io) => {
  if (muxRelayEnabled()) registerMultiplexedRelay(socket, io);
  let replayRunning = false;
  let replayRequested = false;
  let replayTimer: ReturnType<typeof setTimeout> | undefined;
  let releaseDeviceSlot: (() => void) | undefined;
  let replayFailureCount = 0;
  const scheduleReplay = (delayMs: number): void => {
    if (replayTimer || socket.connected === false || !currentLegacyOwner(socket)) return;
    replayTimer = setTimeout(() => { replayTimer = undefined; requestReplay(); }, delayMs);
    replayTimer.unref?.();
  };
  const scheduleBackoff = (): void => {
    const delay = Math.min(30_000, 250 * (2 ** Math.min(replayFailureCount, 7)));
    replayFailureCount += 1;
    scheduleReplay(delay);
  };
  const schedulePendingReplay = async (): Promise<void> => {
    if (!currentLegacyOwner(socket)) return;
    const lease = await db.offlineMessageClaimUntil(socket.userID, socket.channelID);
    const pending = await db.countOfflineMessages({ mailbox: socket.userID, channel: socket.channelID });
    if (!pending) replayFailureCount = 0;
    else if (lease) {
      replayFailureCount = 0;
      scheduleReplay(Math.max(250, lease.getTime() - Date.now() + 25));
    } else scheduleBackoff();
  };
  const backoffAfterReplayFailure = async (): Promise<void> => {
    const authorization = await boundDeviceAuthorization(socket).catch(() => 'unavailable' as const);
    if (authorization === 'inactive') {
      clients.deleteClient(socket.userID, socket.channelID, socket.id);
      socket.disconnect(true);
    } else scheduleBackoff();
  };
  const requestReplay = (): void => {
    replayRequested = true;
    if (replayTimer) { clearTimeout(replayTimer); replayTimer = undefined; }
    if (replayRunning || !currentLegacyOwner(socket)) return;
    replayRunning = true;
    void (async () => {
      try {
        while (replayRequested && currentLegacyOwner(socket)) { replayRequested = false; await deliverOffline(socket, io); }
        await schedulePendingReplay();
      } catch {
        // Transient storage/authorization failures do not imply acceptance. Retry with bounded backoff.
        await backoffAfterReplayFailure();
      } finally {
        replayRunning = false;
        if (replayRequested && currentLegacyOwner(socket)) requestReplay();
      }
    })();
  };
  registerLegacyMailboxWakeup(socket, requestReplay);
  onSafe(socket, "chat-join", async (data: any, ack: Ack) => {
    if (!controlEventLimiter.consume(socket.id)) { ack({ error: 'Rate limit exceeded.' }); return; } // M3e
    if (socket.muxConnectionGeneration) { ack({ error: 'Legacy room join is unavailable on a multiplexed connection.' }); return; }
    // Production hides rejection codes, except 'routing-authorization': it is only reachable after the room-control check
    // passed, and it tells the device that this address is no longer its own, so the chat needs a new invitation.
    const rejectJoin = (error: string, code: string) => { countJoinRejection(code); ack(process.env.NODE_ENV === 'production' && code !== 'routing-authorization' ? { error } : { error, code }); };
    const { userID, channelID, controlCapability, routingProof, deviceAuthorizationProof, proofNonce, protocolFeatures } = data || {};
    const parsedFeatures = parseProtocolFeatures(protocolFeatures);
    if (!data || typeof data !== 'object' || Array.isArray(data) ||
        !Object.keys(data).every((key) => ['userID', 'channelID', 'controlCapability', 'routingProof', 'deviceAuthorizationProof', 'proofNonce', 'protocolFeatures'].includes(key)) ||
        !['userID', 'channelID', 'controlCapability', 'deviceAuthorizationProof', 'proofNonce'].every((key) => key in data) || !validCarrier({ deviceAuthorizationProof, proofNonce }) ||
        parsedFeatures === undefined ||
        !isValidRoomId(userID) ||
        !isValidRoomId(channelID) || !isValidControlCapability(controlCapability)) {
      console.error("Rejected malformed channel join");
      rejectJoin('Channel join rejected.', 'malformed-request');
      return;
    }

    // Independent reads run together (one round trip); each result is then checked in the same order as before.
    const [roomControl, routingAuthorized, channelState] = await Promise.all([
      authorizeRoomControl(channelID, controlCapability),
      authorizeRoutingAddress(channelID, userID, routingProof),
      channelValid(channelID),
    ]);
    if (!roomControl) {
      console.error('Rejected unauthorized channel join');
      rejectJoin('Channel join rejected.', 'room-control');
      return;
    }
    if (!routingAuthorized) {
      console.error('Rejected unauthorized routing identity');
      rejectJoin('Channel join rejected.', 'routing-authorization');
      return;
    }
    if (!await verifyCarrier(socket, { deviceAuthorizationProof, proofNonce }, 'relay:message', true, { channel: channelID, address: userID, proof: routingProof })) {
      console.error('Rejected device authorization proof');
      rejectJoin('Device authorization rejected.', 'device-proof');
      socket.disconnect();
      return;
    }
    // RC1: concurrent sockets are bounded per proven device; the slot is held until disconnect.
    if (!releaseDeviceSlot && socket.deviceId) {
      releaseDeviceSlot = admitDeviceSocket(socket.deviceId);
      if (!releaseDeviceSlot) {
        rejectJoin('Too many connections from this device.', 'device-socket-limit');
        socket.disconnect(true);
        return;
      }
    }
    if (!channelState.valid) {
      console.error("Rejected invalid channel join");
      rejectJoin('Channel join rejected.', 'invalid-channel');
      return;
    }
    const admission = await withRoomOwnershipLock(channelID, userID, async () => {
      // Race fences inside the ownership lock: the same checks again, read together (one round trip).
      let fenced: [unknown, boolean, { valid: boolean }, boolean];
      try {
        fenced = await Promise.all([
          authorizeRoomControl(channelID, controlCapability),
          authorizeRoutingAddress(channelID, userID, routingProof),
          channelValid(channelID),
          socket.connected === false ? Promise.resolve(false) : activeBoundDevice(socket),
        ]);
      } catch { return { error: 'room-authorization' as const }; }
      if (!fenced[0] || !fenced[1] || !fenced[2].valid) return { error: 'room-authorization' as const };
      if (socket.connected === false || !fenced[3]) return { error: 'device-proof' as const };
      const owners = new Set<CustomSocket>();
      const muxOwner = muxRoomOwner(channelID, userID);
      const legacyOwner = legacyRoomOwner(channelID, userID, io);
      if (muxOwner) owners.add(muxOwner);
      if (legacyOwner) owners.add(legacyOwner);
      for (const owner of owners) {
        if (owner === socket) continue;
        const authorization = await boundDeviceAuthorization(owner);
        if (authorization === 'unavailable') return { error: 'room-transport-conflict' as const };
        if (authorization === 'inactive') {
          const wasMuxOwner = !!owner.muxSubscriptions?.size;
          if (muxRoomOwner(channelID, userID) === owner) invalidateMuxDeviceSocket(owner);
          if (clients.getSIDByIDs(userID, channelID)?.sid === owner.id) clients.deleteClient(userID, channelID, owner.id);
          if (!wasMuxOwner) owner.disconnect(true);
          continue;
        }
        if (!sameDeviceOwner(owner, socket)) return { error: 'room-transport-conflict' as const };
      }
      if (muxWouldExceedChannelCapacity(userID, channelID, 2)) return { error: 'channel-full' as const };
      // Final durable check is immediately before the synchronous fencing/install sequence.
      if (socketIsDisconnected(socket) || await boundDeviceAuthorization(socket) !== 'active') return { error: 'device-proof' as const };
      const previousLegacy = legacyRoomOwner(channelID, userID, io);
      const previousMux = muxRoomOwner(channelID, userID);
      if (previousMux) releaseMuxRoomOwner(previousMux, channelID);
      clients.setClientToChannel(userID, channelID, socket.id);
      socket.channelID = channelID;
      socket.userID = userID;
      socket.protocolFeatures = parsedFeatures;
      return { previousLegacy };
    });
    if ('error' in admission) {
      if (admission.error === 'channel-full') {
        socketEmit<SOCKET_TOPIC.LIMIT_REACHED>(SOCKET_TOPIC.LIMIT_REACHED, socket.id, null);
        socket.disconnect(true);
        rejectJoin('Channel is full.', 'channel-full');
      } else if (admission.error === 'device-proof') {
        rejectJoin('Device authorization rejected.', 'device-proof');
        socket.disconnect(true);
      } else if (admission.error === 'room-authorization') rejectJoin('Channel join rejected.', 'room-control');
      else rejectJoin('Room delivery is already owned by another device.', 'room-transport-conflict');
      return;
    }
    const previousConnection = admission.previousLegacy?.id;
    socket.protocolFeatures = parsedFeatures;
    // Reconnection by the same device replaces its previous live registration.
    // Install the new SID first so the old socket's delayed disconnect cannot
    // remove the replacement mapping or emit a false peer-disconnect event.
    if (previousConnection && previousConnection !== socket.id) {
      io.sockets.sockets.get(previousConnection)?.disconnect(true);
    }
    // A same-device Mux socket may own other rooms. Its displaced subscription
    // is synchronously removed above; keep the connection and unrelated rooms alive.
    traceDelivery('relay-join-ready', true);

    const peerFeatures = await notifyRoomPeerFeatures(socket, channelID, userID, io);
    if (!currentLegacyOwner(socket)) { rejectJoin('Room owner changed; retry the connection.', 'room-transport-conflict'); return; }
    ack({ status: 'accepted', peerFeatures });
    countEvent('join_accepted');
    if (socket.accountIdentityReference && socket.deviceId && socket.deviceTrustEpoch) {
      // Remembers which room route this device admitted, so a later wake-up can find its token. No-op unless push is configured.
      recordAdmittedPushRoute(db.getDatabase(), { account: socket.accountIdentityReference, device: socket.deviceId, epoch: socket.deviceTrustEpoch,
        room: channelID, address: userID, control: controlCapability, routingProof: routingProof as string, current: () => currentLegacyOwner(socket) && socket.channelID === channelID && socket.userID === userID });
    } else diagnose('push_route_capture_skipped', { reason: 'no-device-auth', transport: 'legacy' });
  });

  onSafe(socket, 'mailbox-replay', async (_payload: unknown, ack: Ack) => {
    if (!controlEventLimiter.consume(socket.id)) { ack({ error: 'Rate limit exceeded.' }); return; } // M3e
    if (!currentLegacyOwner(socket) || !await activeBoundDevice(socket) || !currentLegacyOwner(socket)) {
      ack({ error: 'Mailbox replay rejected.' });
      return;
    }
    try {
      // Keep explicit replay requests on the same lease-aware retry path as wakeups.
      // A first-contact delivery can be safely rejected before identity pinning; once
      // the user confirms the peer, the durable row must be retried after its claim lease.
      await deliverOffline(socket as CustomSocket, io);
      await schedulePendingReplay();
      ack({ status: 'accepted' });
    } catch {
      await backoffAfterReplayFailure();
      ack({ error: 'Mailbox replay temporarily unavailable.' });
    }
  });

  onSafe(socket, "chat-message", async (payload: { envelope: WireEnvelope; recipientRoutingId?: string } & ProofCarrier, ack: Ack) => {
    if (!socket.userID || !socket.channelID) {
      ack({ error: "Join a channel before sending messages." });
      return;
    }
    if (!rateLimiter.consume(socket.id)) {
      ack({ error: "Rate limit exceeded." });
      return;
    }
    if (isPayloadTooLarge(payload) || !validEnvelopePayload(payload)) {
      ack({ error: "Invalid or oversized encrypted envelope." });
      return;
    }
    if (!currentLegacyOwner(socket) || payload.proofOperation !== 'relay:message' || payload.deviceAuthorizationProof.resource?.conversationId !== socket.channelID || !await verifyCarrier(socket, payload, 'relay:message') || !currentLegacyOwner(socket)) { ack({ error: 'Device authorization rejected.' }); return; }
    const receiverSid = findPeerSid(socket);
    traceDelivery('target-route-found', !!receiverSid);
    if (!receiverSid) {
      const id = randomUUID();
      const timestamp = Date.now();
      const mailbox = payload.recipientRoutingId;
      if (!mailbox) { ack({ error: "No receiver is in the channel." }); return; }
      try {
        const existing = await retainUndeliveredEnvelope(socket.channelID, mailbox, socket.userID, payload.envelope, id, timestamp, socket.deviceId);
        traceMessageRelay('mailbox-durable', socket.channelID, existing.id, existing.terminalRejection ? 'terminal-rejection' : 'stored', { userId: socket.userID, recipientRoutingId: mailbox });
        traceDelivery('envelope-stored', true);
        ack({ id: existing.id, timestamp: existing.timestamp, stored: !existing.terminalRejection, ...(existing.terminalRejection ? { terminalRejection: true } : {}) });
        if (!existing.terminalRejection && !existing.discarded) await wakeRoomMailbox(socket.channelID, mailbox, io);
      } catch (error) { ack({ error: error instanceof StorageFullError ? STORAGE_FULL_MESSAGE : error instanceof Error && error.message === 'MAILBOX_QUOTA' ? "Mailbox quota exceeded." : "Message could not be queued." }); }
      return;
    }

    const id = randomUUID();
    const timestamp = Date.now();
    traceDelivery('envelope-stored', false);
    traceDelivery('socket-dispatch-attempted', true);
    const receiverSocket = io.sockets.sockets.get(receiverSid);
    if (!receiverSocket) {
      traceDelivery('socket-dispatch-success', false);
      ack({ error: 'Receiver is unavailable.' });
      return;
    }
    if (!await activeBoundDevice(receiverSocket as CustomSocket) || !currentLegacyOwner(receiverSocket as CustomSocket) || !currentLegacyOwner(socket)) { ack({ error: 'Receiver is unavailable.' }); return; }
    const receiverId = clients.getReceiverIDBySenderID(socket.userID, socket.channelID);
    if (!receiverId) { ack({ error: 'Receiver is unavailable.' }); return; }
    const delivered = await new Promise<RecipientOutcome | undefined>((resolve) => {
      const timeout = setTimeout(() => resolve({ outcome: 'retryable' }), LIVE_DELIVERY_ACK_MS);
      receiverSocket.emit(SOCKET_TOPIC.CHAT_MESSAGE, {
        id,
        timestamp,
        sender: socket.userID,
        envelope: payload.envelope,
      }, (response?: RecipientOutcome) => {
        clearTimeout(timeout);
        resolve(response);
      });
    });
    const recipientStillOwns = currentLegacyOwner(receiverSocket as CustomSocket) && await activeBoundDevice(receiverSocket as CustomSocket) && currentLegacyOwner(receiverSocket as CustomSocket);
    const accepted = recipientStillOwns && acceptedOutcome(delivered);
    traceMessageRelay('live-recipient-acceptance-result', socket.channelID, id, accepted ? 'accepted' : 'pending', { userId: socket.userID, recipientRoutingId: receiverId, deviceId: receiverSocket.deviceId });
    traceDelivery('socket-dispatch-success', accepted);
    if (delivered?.outcome === 'permanent-rejection' && permanentReason(delivered.reasonClass) && recipientStillOwns) {
      try {
        const recorded = await db.recordOfflineRejection({
          id, dedupeKey: roomEnvelopeDedupeKey(socket.channelID, receiverId, socket.userID, payload.envelope),
          channel: socket.channelID, mailbox: receiverId, sender: socket.userID, timestamp,
          expiresAt: new Date(timestamp + OFFLINE_TTL_MS), terminalReason: delivered.reasonClass,
        });
        if (recorded === 'rejected' || recorded === 'duplicate') {
          ack({ id, timestamp, terminalRejection: true });
          return;
        }
      } catch { /* Preserve the opaque message as retryable if terminal accounting fails. */ }
    }
    if (accepted) {
      ack({ id, timestamp });
      return;
    }

    // A live client can decline before peer verification, or its ACK can be
    // lost. Retain the same opaque envelope for authenticated mailbox replay.
    if (!receiverId) { ack({ error: 'Receiver is unavailable.' }); return; }
    try {
      const stored = await retainUndeliveredEnvelope(socket.channelID, receiverId, socket.userID, payload.envelope, id, timestamp, socket.deviceId);
      traceMessageRelay('mailbox-durable-after-live-failure', socket.channelID, stored.id, stored.terminalRejection ? 'terminal-rejection' : 'stored', { userId: socket.userID, recipientRoutingId: receiverId });
      traceDelivery('envelope-stored', true);
      ack({ id: stored.id, timestamp: stored.timestamp, stored: !stored.terminalRejection, ...(stored.terminalRejection ? { terminalRejection: true } : {}) });
      if (!stored.terminalRejection && !stored.discarded) await wakeRoomMailbox(socket.channelID, receiverId, io);
    } catch (error) {
      ack({ error: error instanceof StorageFullError ? STORAGE_FULL_MESSAGE : error instanceof Error && error.message === 'MAILBOX_QUOTA' ? 'Mailbox quota exceeded.' : 'Message could not be queued.' });
    }
  });

  onSafe(socket, "webrtc-signal", async (payload: { envelope: WireEnvelope } & ProofCarrier, ack: Ack) => {
    traceCallRelay('signal-received', true);
    if (!socket.userID || !socket.channelID) {
      ack({ error: "Join a channel before signaling." });
      return;
    }
    if (!rateLimiter.consume(socket.id)) {
      ack({ error: "Rate limit exceeded." });
      return;
    }
    if (isPayloadTooLarge(payload) || !validEnvelopePayload(payload)) {
      ack({ error: "Invalid or oversized encrypted envelope." });
      return;
    }
    if (payload.proofOperation !== 'relay:signal' && payload.proofOperation !== 'device-control') { ack({ error: 'Device authorization rejected.' }); return; }
    if (payload.deviceAuthorizationProof.resource?.conversationId !== socket.channelID) { ack({ error: 'Device authorization rejected.' }); return; }
    if (!currentLegacyOwner(socket)) { ack({ error: 'Device authorization rejected.' }); return; }
    // The receiver is known in memory, so its device check runs together with the sender's proof check (one round trip).
    const earlyReceiverSid = findPeerSid(socket);
    const earlyReceiver = earlyReceiverSid ? io.sockets.sockets.get(earlyReceiverSid) as CustomSocket | undefined : undefined;
    const [senderAuthorized, receiverActive] = await Promise.all([
      verifyCarrier(socket, payload, payload.proofOperation),
      earlyReceiver ? activeBoundDevice(earlyReceiver) : Promise.resolve(false),
    ]);
    if (!senderAuthorized || !currentLegacyOwner(socket)) { ack({ error: 'Device authorization rejected.' }); return; }
    traceCallRelay('signal-authorized', true);
    const receiverSid = findPeerSid(socket);
    traceCallRelay('recipient-found', !!receiverSid);
    if (!receiverSid) {
      const peer = muxPeerForLegacy(socket.channelID, socket.userID);
      const recipient = peer?.muxSubscriptions?.get(socket.channelID)?.routingAddress;
      if (recipient && await routeRoomSignal(socket, socket.channelID, socket.userID, recipient, payload.envelope, io)) { ack({ status: 'ok' }); return; }
      ack({ error: 'No receiver is in the channel.' });
      return;
    }

    traceCallRelay('forward-attempted', true);
    const receiverSocket = io.sockets.sockets.get(receiverSid) as CustomSocket | undefined;
    // Reuse the concurrent check only if the receiver is still the same socket; otherwise check the new one.
    const receiverSocketPresent = !!receiverSocket && (receiverSocket === earlyReceiver ? receiverActive : await activeBoundDevice(receiverSocket));
    traceCallRelay('forward-socket-present', receiverSocketPresent);
    if (!receiverSocketPresent || !currentLegacyOwner(socket) || !currentLegacyOwner(receiverSocket)) { ack({ error: 'Receiver is unavailable.' }); return; }
    socketEmit<SOCKET_TOPIC.WEBRTC_SESSION_DESCRIPTION>(SOCKET_TOPIC.WEBRTC_SESSION_DESCRIPTION, receiverSid, {
      envelope: payload?.envelope,
    });
    ack({ status: "ok" });
  });

  // Content-free incoming-call wake-up, requested by the CALLER's client. The relay cannot see invites, so it never guesses.
  // The ack is immediate and identical whether or not anything is sent; the wake itself is fire-and-forget (see push/callWake.ts).
  onSafe(socket, 'call-wake', async (payload: Record<string, unknown>, ack: Ack) => {
    if (!controlEventLimiter.consume(socket.id)) { ack({ error: 'Rate limit exceeded.' }); return; }
    const raw = payload as Record<string, unknown>;
    const kind = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw.kind : undefined;
    if (!socket.userID || !socket.channelID || !payload || typeof payload !== 'object' || Array.isArray(payload) ||
        !exactKeys(payload, ['version', 'kind', 'wakeId', 'recipientRoutingId', 'deviceAuthorizationProof', 'proofNonce', 'proofOperation']) ||
        payload.version !== 1 || (kind !== 'ring' && kind !== 'cancel') || !validWakeId(payload.wakeId) || payload.proofOperation !== 'relay:signal' ||
        !isValidRoomId(payload.recipientRoutingId) || payload.recipientRoutingId === socket.userID || !validCarrier(payload) ||
        (payload as unknown as ProofCarrier).deviceAuthorizationProof.resource?.conversationId !== socket.channelID) { ack({ error: 'Call wake rejected.' }); return; }
    if (!currentLegacyOwner(socket) || !await verifyCarrier(socket, payload as unknown as ProofCarrier, 'relay:signal') || !currentLegacyOwner(socket)) { ack({ error: 'Device authorization rejected.' }); return; }
    const room = socket.channelID; const recipient = raw.recipientRoutingId as string;
    const present = !!(legacyRoomOwner(room, recipient, io) ?? muxRoomOwner(room, recipient));
    ack({ status: 'accepted', peer: present ? 'present' : 'absent' });
    if (kind === 'ring') countEvent('call_wake_requested');
    requestCallWake(db.getDatabase(), { room, recipient, callerAccount: socket.accountIdentityReference!, callerDevice: socket.deviceId!, wakeId: raw.wakeId as string, kind: kind as 'ring' | 'cancel' });
  });

  // Optional TURN for a call in this room: same proof and room-owner checks as call-wake. Empty list when TURN is off.
  onSafe(socket, 'call-relay-credentials', async (payload: Record<string, unknown>, ack: Ack) => {
    if (!controlEventLimiter.consume(socket.id)) { ack({ error: 'Rate limit exceeded.' }); return; }
    if (!socket.userID || !socket.channelID || !payload || typeof payload !== 'object' || Array.isArray(payload) ||
        !exactKeys(payload, ['version', 'deviceAuthorizationProof', 'proofNonce', 'proofOperation']) || payload.version !== 1 ||
        payload.proofOperation !== 'relay:signal' || !validCarrier(payload) ||
        (payload as unknown as ProofCarrier).deviceAuthorizationProof.resource?.conversationId !== socket.channelID) { ack({ error: 'Call relay rejected.' }); return; }
    if (!currentLegacyOwner(socket) || !await verifyCarrier(socket, payload as unknown as ProofCarrier, 'relay:signal') || !currentLegacyOwner(socket)) { ack({ error: 'Device authorization rejected.' }); return; }
    const iceServers = await mintCallRelayCredentials();
    if (iceServers.length) countEvent('call_relay_credentials_issued');
    ack({ status: 'ok', iceServers, ttlSeconds: CALL_RELAY_TTL_SECONDS });
  });

  // K3-307: content-free "please start a fresh session" to the other participant of this room, if connected.
  onSafe(socket, 'session-repair-request', async (payload: Record<string, unknown>, ack: Ack) => {
    if (!controlEventLimiter.consume(socket.id)) { ack({ error: 'Rate limit exceeded.' }); return; }
    if (!socket.userID || !socket.channelID || !payload || typeof payload !== 'object' || Array.isArray(payload) ||
        !(exactKeys(payload, [...LEGACY_REPAIR_KEYS]) || exactKeys(payload, [...LEGACY_REPAIR_KEYS, 'authenticatedRequest'])) ||
        parseAuthenticatedRepairRequest(payload.authenticatedRequest) === null || payload.version !== 1 ||
        payload.proofOperation !== 'relay:signal' || !validCarrier(payload) ||
        (payload as unknown as ProofCarrier).deviceAuthorizationProof.resource?.conversationId !== socket.channelID) { ack({ error: 'Session repair rejected.' }); return; }
    if (!currentLegacyOwner(socket) || !await verifyCarrier(socket, payload as unknown as ProofCarrier, 'relay:signal') || !currentLegacyOwner(socket)) { ack({ error: 'Device authorization rejected.' }); return; }
    if (!sessionRepairForwardingEnabled()) { ack({ status: 'ok', forwarded: false }); return; }
    if (!sessionRepairLimiter.allow(socket.channelID, socket.userID)) { ack({ error: 'Rate limit exceeded.' }); return; }
    const recipient = clients.getReceiverIDBySenderID(socket.userID, socket.channelID) ?? muxPeerForLegacy(socket.channelID, socket.userID)?.muxSubscriptions?.get(socket.channelID)?.routingAddress;
    ack({ status: 'ok', forwarded: await forwardSessionRepair(socket.channelID, socket.userID, recipient, io, parseAuthenticatedRepairRequest((payload as Record<string, unknown>).authenticatedRequest) ?? undefined) });
  });

  onSafe(socket, 'recipient-rejected', async (payload: { id?: unknown; roomId?: unknown; claimId?: unknown; reasonClass?: unknown }, ack: Ack) => {
    if (!deliveryAckLimiter.consume(socket.id)) { ack({ error: 'Rate limit exceeded.' }); return; } // M3e
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
        !exactKeys(payload, ['id', 'roomId', 'claimId', 'reasonClass']) ||
        !isValidRoomId(payload.id) || !isValidRoomId(payload.roomId) || !isValidRoomId(payload.claimId) ||
        !permanentReason(payload.reasonClass)) {
      ack({ error: 'Terminal mailbox result rejected.' });
      return;
    }
    if (!currentLegacyOwner(socket) || payload.roomId !== socket.channelID || !await activeBoundDevice(socket) || !currentLegacyOwner(socket)) {
      ack({ error: 'Terminal mailbox result rejected.' });
      return;
    }
    try {
      const result = await db.rejectOfflineMessage(payload.id, socket.userID, socket.channelID, payload.claimId, payload.reasonClass);
      if (result === 'stale') {
        ack({ error: 'Terminal mailbox result rejected.' });
        return;
      }
      const peerAddress = clients.getReceiverIDBySenderID(socket.userID, socket.channelID) ?? muxPeerForLegacy(socket.channelID, socket.userID)?.muxSubscriptions?.get(socket.channelID)?.routingAddress;
      if (peerAddress) await notifyRoomSender(socket.channelID, peerAddress, payload.id, 'rejected', io);
      ack({ status: result });
    } catch {
      // A failed terminal write is not an acceptance or a permanent decision.
      ack({ error: 'Terminal mailbox result unavailable.' });
    }
  });

  onSafe(socket, "received", async (payload: { id?: unknown; claimId?: unknown }, _ack: Ack) => {
    if (!deliveryAckLimiter.consume(socket.id)) return; // M3e: the mailbox lease retries an unacknowledged message
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
        !Object.keys(payload).every((key) => key === 'id' || key === 'claimId') || !isValidRoomId(payload.id) ||
        (payload.claimId !== undefined && !isValidRoomId(payload.claimId))) {
      return;
    }
    const { id, claimId } = payload as { id: string; claimId?: string };
    if (!currentLegacyOwner(socket) || !await activeBoundDevice(socket) || !currentLegacyOwner(socket)) return;
    traceMessageRelay('recipient-received-callback', socket.channelID, id, 'application-accepted', { userId: socket.userID, deviceId: socket.deviceId });
    const removed = await db.ackOfflineMessage(id, socket.userID, socket.channelID, claimId);
    if (claimId && !removed) return;
    const peerAddress = clients.getReceiverIDBySenderID(socket.userID, socket.channelID) ?? muxPeerForLegacy(socket.channelID, socket.userID)?.muxSubscriptions?.get(socket.channelID)?.routingAddress;
    if (peerAddress) await notifyRoomSender(socket.channelID, peerAddress, id, 'accepted', io);
  });

  socket.on("disconnect", () => {
    const { channelID, userID } = socket;
    if (replayTimer) clearTimeout(replayTimer);
    replayRequested = false;
    rateLimiter.reset(socket.id);
    controlEventLimiter.reset(socket.id); deliveryAckLimiter.reset(socket.id);
    releaseDeviceSlot?.(); releaseDeviceSlot = undefined;
    if (!(channelID && userID)) {
      return;
    }
    try {
      const receiver = findPeerSid(socket);
      const removedCurrentConnection = clients.deleteClient(userID, channelID, socket.id);
      if (receiver && removedCurrentConnection) {
        socketEmit<SOCKET_TOPIC.ON_ALICE_DISCONNECTED>(SOCKET_TOPIC.ON_ALICE_DISCONNECTED, receiver, null);
      }
    } catch {
      console.warn('Socket cleanup failed');
    }
  });

  socket.emit(SOCKET_TOPIC.MESSAGE, "ping!");
};

export default connectionListener;
