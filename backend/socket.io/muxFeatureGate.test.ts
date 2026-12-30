import { createServer, type Server as HttpServer } from 'http';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { io as connect, type Socket } from 'socket.io-client';
import type { Server } from 'socket.io';
import db from '../db';
import { LINK_COLLECTION, PREKEY_COLLECTION } from '../db/const';
import * as durableTrust from '../security/durableDeviceTrust';
import { hashControlCapability } from '../security/controlCapability';
import { initSocket, type CustomSocket } from './index';
import getClients from './clients';
import { mayWriteSessionStart } from '../../service/src/crypto/sessionStartGuard';
import { muxRoomOwner, notifyRoomPeerFeatures, registerMultiplexedRelay, revokeMuxDeviceSubscriptions, testOnlyResetMuxDeviceRegistry, withRoomOwnershipLock } from './multiplexed';

const events = ['mux-authenticate', 'mux-subscribe', 'mux-unsubscribe', 'mux-send-message', 'mux-send-signal', 'mux-mailbox-replay'] as const;
const envelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { opaque: 'test-ciphertext' } };
type RecordResponse = Record<string, unknown>;
const ack = (socket: Socket, event: string, payload: unknown): Promise<RecordResponse> => socket.timeout(2_000).emitWithAck(event, payload);
const savedEnv = { node: process.env.NODE_ENV, flag: process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY, productionOptIn: process.env.K3NCRYPT_MUX_PRODUCTION_OPT_IN };
const records = new Map<string, { deviceId: string; accountIdentityReference: string; trustEpoch: number; state: string }>();
let authorizationReadUnavailableFor: string | undefined;
const verify = jest.fn(async (proof: { deviceId: string; trustEpoch?: number }) => {
  const record = records.get(proof.deviceId);
  if (!record || record.state !== 'active' || record.trustEpoch !== proof.trustEpoch) throw new Error('Device proof rejected.');
  return record;
});
let http: HttpServer; let relay: Server; let url: string;
const sockets: Socket[] = [];
let persistentReadySpy: jest.SpyInstance<boolean> | undefined;

const peer = async (identity?: { deviceId: string; accountIdentityReference: string }) => {
  const deviceId = identity?.deviceId ?? randomUUID(); const accountIdentityReference = identity?.accountIdentityReference ?? `gate-${randomUUID()}`;
  if (!identity) records.set(deviceId, { deviceId, accountIdentityReference, trustEpoch: 1, state: 'active' });
  const trustEpoch = records.get(deviceId)?.trustEpoch ?? 1;
  const socket = connect(url, { transports: ['websocket'], forceNew: true, reconnection: false });
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject); });
  const proof = (operation: string, resource: object = {}) => {
    const nonce = randomUUID();
    return { deviceAuthorizationProof: { version: 1, proofId: randomUUID(), deviceId, accountIdentityReference,
      operation, resource, trustEpoch, nonce, expiresAt: Date.now() + 60_000 }, proofNonce: nonce, proofOperation: operation };
  };
  return { socket, proof, server: relay.sockets.sockets.get(socket.id!) as CustomSocket, deviceId, accountIdentityReference };
};
const room = async () => {
  const roomId = randomUUID(); const controlCapability = randomBytes(32).toString('base64url');
  const routes = [randomUUID(), randomUUID()]; const proofs = routes.map(() => randomBytes(32).toString('base64url'));
  await db.insertInDb({ hash: roomId, controlCapabilityHash: hashControlCapability(controlCapability), deleted: false, expired: false }, LINK_COLLECTION);
  for (let i = 0; i < 2; i += 1) await db.insertInDb({ channel: roomId, address: routes[i],
    renewalProofHash: createHash('sha256').update(`k3ncrypt-prekey-renewal-v1\0${proofs[i]}`).digest('hex'), expiresAt: new Date(Date.now() + 60_000) }, PREKEY_COLLECTION);
  return { roomId, controlCapability, routes, proofs };
};
const authenticate = (p: Awaited<ReturnType<typeof peer>>) => ack(p.socket, 'mux-authenticate', {
  connectionGeneration: p.socket.id, ...p.proof('relay:connect', { connectionGeneration: p.socket.id }),
});
const subscribe = (p: Awaited<ReturnType<typeof peer>>, r: Awaited<ReturnType<typeof room>>, side: number) => ack(p.socket, 'mux-subscribe', {
  version: 1, roomId: r.roomId, routingAddress: r.routes[side], peerRoutingAddress: r.routes[1 - side],
  controlCapability: r.controlCapability, routingProof: r.proofs[side], connectionGeneration: p.socket.id,
  protocolFeatures: ['room-message-v1', 'room-call-signal-v2'],
  ...p.proof('relay:subscribe', { conversationId: r.roomId, routingAddress: r.routes[side], peerRoutingAddress: r.routes[1 - side], connectionGeneration: p.socket.id }),
});
const legacyJoin = (p: Awaited<ReturnType<typeof peer>>, r: Awaited<ReturnType<typeof room>>, side: number) => {
  const carrier = p.proof('relay:message');
  return ack(p.socket, 'chat-join', { userID: r.routes[side], channelID: r.roomId,
    controlCapability: r.controlCapability, routingProof: r.proofs[side],
    deviceAuthorizationProof: carrier.deviceAuthorizationProof, proofNonce: carrier.proofNonce });
};

beforeAll(async () => {
  jest.spyOn(durableTrust, 'durableDeviceTrustAuthority').mockReturnValue({ verify } as never);
  jest.spyOn(db, 'getDatabase').mockReturnValue({ collection: () => ({ findOne: async (filter: { deviceId: string }) => {
    if (filter.deviceId === authorizationReadUnavailableFor) throw new Error('injected authorization-store outage');
    return records.get(filter.deviceId);
  } }) } as never);
  jest.spyOn(db, 'storeOfflineMessage');
  http = createServer(); relay = initSocket(http);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const address = http.address();
  if (!address || typeof address === 'string') throw new Error('Test listener unavailable.');
  url = `http://127.0.0.1:${address.port}`;
});
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.disconnect();
  // Drain the actual server disconnect events before changing environment policy.
  await new Promise<void>(resolve => setImmediate(resolve));
  relay.disconnectSockets(true);
  testOnlyResetMuxDeviceRegistry();
  authorizationReadUnavailableFor = undefined;
  persistentReadySpy?.mockRestore();
  persistentReadySpy = undefined;
  jest.clearAllMocks();
});
afterAll(async () => {
  await new Promise<void>(resolve => relay.close(() => resolve()));
  jest.restoreAllMocks();
  if (savedEnv.node === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = savedEnv.node;
  if (savedEnv.flag === undefined) delete process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY; else process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = savedEnv.flag;
  if (savedEnv.productionOptIn === undefined) delete process.env.K3NCRYPT_MUX_PRODUCTION_OPT_IN; else process.env.K3NCRYPT_MUX_PRODUCTION_OPT_IN = savedEnv.productionOptIn;
});

it.each([
  ['production', undefined, 'true'], ['production', 'true', undefined], ['production', 'true', 'false'],
  ['production', 'true', 'TRUE'], ['production', 'false', 'true'], ['production', 'TRUE', 'true'],
  ['production', 'yes', 'true'],
  ['staging', 'true', undefined], ['<missing>', 'true', undefined],
  ['development', undefined, 'true'], ['development', 'false', 'true'], ['development', 'TRUE', 'true'],
  ['test', undefined, 'true'], ['test', 'false', 'true'],
])('disables the full Mux surface in %s with message flag %s and production opt-in %s while legacy messages remain usable', async (node, flag, productionOptIn) => {
  if (node === '<missing>') delete process.env.NODE_ENV; else process.env.NODE_ENV = node;
  if (flag === undefined) delete process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY; else process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = flag;
  if (productionOptIn === undefined) delete process.env.K3NCRYPT_MUX_PRODUCTION_OPT_IN; else process.env.K3NCRYPT_MUX_PRODUCTION_OPT_IN = productionOptIn;
  const r = await room(); const alice = await peer(); const bob = await peer();
  const databaseReads = jest.mocked(db.getDatabase);
  const verificationBoundary = jest.mocked(durableTrust.durableDeviceTrustAuthority);
  for (const event of events) expect(alice.server.listenerCount(event)).toBe(0);
  // The exported registration path must also enforce the policy.
  registerMultiplexedRelay(alice.server, relay);
  for (const event of events) expect(alice.server.listenerCount(event)).toBe(0);
  await Promise.all(events.map(event => expect(alice.socket.timeout(100).emitWithAck(event, {
    version: 1, roomId: r.roomId, routingAddress: r.routes[0], peerRoutingAddress: r.routes[1],
    connectionGeneration: alice.socket.id, controlCapability: r.controlCapability, routingProof: r.proofs[0],
    envelope, ...alice.proof('relay:connect', { connectionGeneration: alice.socket.id }),
  })).rejects.toThrow()));
  expect(alice.server.muxConnectionGeneration).toBeUndefined();
  expect(alice.server.muxSubscriptions).toBeUndefined();
  expect(getClients().getClientsByChannel(r.roomId)).toEqual({});
  expect(databaseReads).not.toHaveBeenCalled();
  expect(verificationBoundary).not.toHaveBeenCalled();
  expect(verify).not.toHaveBeenCalled();
  expect(db.storeOfflineMessage).not.toHaveBeenCalled();
  // Join with correctly correlated proof nonces.
  for (const [p, side] of [[alice, 0], [bob, 1]] as const) {
    const carrier = p.proof('relay:message');
    expect(await ack(p.socket, 'chat-join', { userID: r.routes[side], channelID: r.roomId,
      controlCapability: r.controlCapability, routingProof: r.proofs[side], deviceAuthorizationProof: carrier.deviceAuthorizationProof,
      proofNonce: carrier.proofNonce })).toMatchObject({ status: 'accepted' });
  }
  const received = new Promise<RecordResponse>(resolve => bob.socket.once('chat-message', (message, accept) => { accept({ outcome: 'accepted' }); resolve(message); }));
  expect(await ack(alice.socket, 'chat-message', { envelope, ...alice.proof('relay:message', { conversationId: r.roomId }) })).toHaveProperty('id');
  expect(await received).toMatchObject({ envelope, sender: r.routes[0] });
});

it.each([
  ['development', undefined], ['production', 'true'],
])('enables two rooms, background delivery and call signaling with valid %s opt-ins', async (node, productionOptIn) => {
  process.env.NODE_ENV = node;
  process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true';
  if (productionOptIn === undefined) delete process.env.K3NCRYPT_MUX_PRODUCTION_OPT_IN;
  else process.env.K3NCRYPT_MUX_PRODUCTION_OPT_IN = productionOptIn;
  if (node === 'production') persistentReadySpy = jest.spyOn(db, 'persistentStorageReady').mockReturnValue(true);
  const first = await room(); const second = await room(); const alice = await peer(); const bob = await peer(); const carol = await peer();
  for (const p of [alice, bob, carol]) expect(await authenticate(p)).toMatchObject({ status: 'authenticated' });
  for (const [p, r, side] of [[alice, first, 0], [alice, second, 0], [bob, first, 1], [carol, second, 1]] as const)
    expect(await subscribe(p, r, side)).toMatchObject({ status: 'subscribed', roomId: r.roomId });
  expect(alice.server.muxSubscriptions?.size).toBe(2);
  const received = new Promise<RecordResponse>(resolve => alice.socket.once('mux-envelope', (frame, accept) => {
    accept({ outcome: 'accepted', roomId: frame.roomId, id: frame.id, claimId: frame.claimId,
      connectionGeneration: frame.connectionGeneration, subscriptionNonce: frame.subscriptionNonce }); resolve(frame);
  }));
  expect(await ack(carol.socket, 'mux-send-message', { version: 1, roomId: second.roomId, envelope,
    ...carol.proof('relay:message', { conversationId: second.roomId, routingAddress: second.routes[1], peerRoutingAddress: second.routes[0], connectionGeneration: carol.socket.id }) })).toMatchObject({ status: 'stored' });
  expect(await received).toMatchObject({ roomId: second.roomId, envelope, senderRoutingAddress: second.routes[1] });
  const signal = new Promise<RecordResponse>(resolve => alice.socket.once('mux-call-signal', resolve));
  expect(await ack(bob.socket, 'mux-send-signal', { version: 1, roomId: first.roomId, envelope,
    ...bob.proof('relay:signal', { conversationId: first.roomId, routingAddress: first.routes[1], peerRoutingAddress: first.routes[0], connectionGeneration: bob.socket.id }) })).toMatchObject({ status: 'routed' });
  expect(await signal).toMatchObject({ roomId: first.roomId, envelope });
  await new Promise<void>(resolve => setImmediate(resolve));
  jest.clearAllMocks();
  process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'false';
  // Even previously registered handlers must stop before authorization or state writes.
  for (const event of events) expect(await ack(alice.socket, event, {})).toHaveProperty('error');
  expect(verify).not.toHaveBeenCalled(); expect(db.getDatabase).not.toHaveBeenCalled(); expect(db.storeOfflineMessage).not.toHaveBeenCalled();
});

it('bounds queued Mux socket operations and returns retryable backpressure', async () => {
  process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true';
  const device = await peer();
  const originalVerify = verify.getMockImplementation()!;
  let releaseVerification!: () => void;
  const verificationGate = new Promise<void>(resolve => { releaseVerification = resolve; });
  verify.mockImplementationOnce(async (...args) => { await verificationGate; return originalVerify(...args); });

  const operations = Array.from({ length: 66 }, () => ack(device.socket, 'mux-authenticate', {
    connectionGeneration: device.socket.id, ...device.proof('relay:connect', { connectionGeneration: device.socket.id }),
  }));
  const fullQueue = await Promise.race(operations.map(operation => operation.then(result => result.code === 'backpressure')));
  expect(fullQueue).toBe(true);
  releaseVerification();
  const results = await Promise.all(operations);
  expect(results.filter(result => result.code === 'backpressure')).toHaveLength(2);
  expect(results.filter(result => result.status === 'authenticated')).toHaveLength(64);
});

it('keeps legacy as the exclusive room owner and delivers one live message with one recipient acceptance', async () => {
  process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true';
  const r = await room(); const alice = await peer(); const bob = await peer(); const muxContender = await peer();
  expect(await legacyJoin(alice, r, 0)).toMatchObject({ status: 'accepted' });
  expect(await legacyJoin(bob, r, 1)).toMatchObject({ status: 'accepted' });
  expect(await authenticate(muxContender)).toMatchObject({ status: 'authenticated' });
  expect(await subscribe(muxContender, r, 0)).toHaveProperty('error');
  expect(muxContender.server.muxSubscriptions?.has(r.roomId)).not.toBe(true);

  let recipientAcceptances = 0; let deliveredEvents = 0;
  const received = new Promise<RecordResponse>(resolve => bob.socket.once('chat-message', (message, accept) => {
    deliveredEvents += 1; recipientAcceptances += 1; accept({ outcome: 'accepted' }); resolve(message);
  }));
  const result = await ack(alice.socket, 'chat-message', { envelope, ...alice.proof('relay:message', { conversationId: r.roomId }) });
  expect(result).toHaveProperty('id');
  expect(await received).toMatchObject({ envelope, sender: r.routes[0] });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(deliveredEvents).toBe(1);
  expect(recipientAcceptances).toBe(1);
  expect(alice.server.muxSubscriptions).toBeUndefined();
});

it('keeps Mux as the exclusive room owner and prevents legacy competing delivery acknowledgements', async () => {
  process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true';
  const r = await room(); const alice = await peer(); const bob = await peer(); const legacyContender = await peer();
  for (const p of [alice, bob]) expect(await authenticate(p)).toMatchObject({ status: 'authenticated' });
  expect(await subscribe(alice, r, 0)).toMatchObject({ status: 'subscribed' });
  expect(await subscribe(bob, r, 1)).toMatchObject({ status: 'subscribed' });
  expect(await legacyJoin(legacyContender, r, 0)).toMatchObject({ error: expect.any(String), code: 'room-transport-conflict' });
  expect(legacyContender.server.userID).toBeUndefined();

  let muxDeliveries = 0; let muxAcceptances = 0; let senderStatuses = 0;
  const status = new Promise<void>(resolve => bob.socket.on('mux-delivery-status', (value) => {
    if (value.status === 'accepted' && value.roomId === r.roomId) { senderStatuses += 1; resolve(); }
  }));
  const received = new Promise<RecordResponse>(resolve => alice.socket.once('mux-envelope', (frame, accept) => {
    muxDeliveries += 1; accept({ outcome: 'accepted', roomId: frame.roomId, id: frame.id, claimId: frame.claimId,
      connectionGeneration: frame.connectionGeneration, subscriptionNonce: frame.subscriptionNonce });
    muxAcceptances += 1; resolve(frame);
  }));
  expect(await ack(bob.socket, 'mux-send-message', { version: 1, roomId: r.roomId, envelope,
    ...bob.proof('relay:message', { conversationId: r.roomId, routingAddress: r.routes[1], peerRoutingAddress: r.routes[0], connectionGeneration: bob.socket.id }) }))
    .toMatchObject({ status: 'stored' });
  expect(await received).toMatchObject({ roomId: r.roomId, envelope, senderRoutingAddress: r.routes[1] });
  await status;
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(muxDeliveries).toBe(1);
  expect(muxAcceptances).toBe(1);
  expect(senderStatuses).toBe(1);
  expect(legacyContender.server.muxSubscriptions).toBeUndefined();
});

it('arbitrates concurrent legacy join and Mux subscribe with exactly one room owner', async () => {
  process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true';
  const r = await room(); const legacy = await peer(); const mux = await peer();
  expect(await authenticate(mux)).toMatchObject({ status: 'authenticated' });

  const [legacyResult, muxResult] = await Promise.all([legacyJoin(legacy, r, 0), subscribe(mux, r, 0)]);
  const legacyOwns = legacyResult.status === 'accepted';
  const muxOwns = muxResult.status === 'subscribed';
  expect(Number(legacyOwns) + Number(muxOwns)).toBe(1);
  expect(getClients().getSIDByIDs(r.routes[0], r.roomId)?.sid === legacy.socket.id).toBe(legacyOwns);
  expect(mux.server.muxSubscriptions?.has(r.roomId) === true).toBe(muxOwns);
});

it('replays a durably queued legacy message after the legacy room owner releases the room to Mux', async () => {
  process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true';
  const r = await room(); const legacySender = await peer();
  expect(await legacyJoin(legacySender, r, 1)).toMatchObject({ status: 'accepted' });
  const queued = await ack(legacySender.socket, 'chat-message', { envelope,
    ...legacySender.proof('relay:message', { conversationId: r.roomId }), recipientRoutingId: r.routes[0] });
  expect(queued).toMatchObject({ stored: true });

  legacySender.socket.disconnect();
  await new Promise<void>(resolve => setImmediate(resolve));
  const muxRecipient = await peer();
  expect(await authenticate(muxRecipient)).toMatchObject({ status: 'authenticated' });
  const subscribed = await subscribe(muxRecipient, r, 0);
  expect(subscribed).toMatchObject({ status: 'subscribed' });

  const originalAckOffline = db.ackOfflineMessage;
  let resolveDurableAck!: (removed: boolean) => void;
  const durableAck = new Promise<boolean>(resolve => { resolveDurableAck = resolve; });
  const ackOffline = jest.spyOn(db, 'ackOfflineMessage').mockImplementation(async (...args) => {
    const removed = await originalAckOffline(...args);
    resolveDurableAck(removed);
    return removed;
  });
  let deliveries = 0; let recipientAcceptances = 0;
  const received = new Promise<RecordResponse>(resolve => muxRecipient.socket.once('mux-envelope', (frame, accept) => {
    deliveries += 1;
    accept({ outcome: 'accepted', roomId: frame.roomId, id: frame.id, claimId: frame.claimId,
      connectionGeneration: frame.connectionGeneration, subscriptionNonce: frame.subscriptionNonce });
    recipientAcceptances += 1; resolve(frame);
  }));
  expect(await ack(muxRecipient.socket, 'mux-mailbox-replay', { version: 1, roomId: r.roomId,
    connectionGeneration: muxRecipient.socket.id, subscriptionNonce: subscribed.subscriptionNonce })).toMatchObject({ status: 'accepted' });
  expect(await received).toMatchObject({ id: queued.id, roomId: r.roomId, senderRoutingAddress: r.routes[1], envelope });
  expect(await durableAck).toBe(true);
  expect(deliveries).toBe(1);
  expect(recipientAcceptances).toBe(1);
  expect(ackOffline).toHaveBeenCalledTimes(1);
  expect(ackOffline).toHaveBeenCalledWith(queued.id, r.routes[0], r.roomId, expect.any(String));
});

it('retries a recoverably stalled FIFO head before delivering later mailbox entries', async () => {
  process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true';
  const r = await room(); const sender = await peer(); const recipient = await peer();
  for (const p of [sender, recipient]) expect(await authenticate(p)).toMatchObject({ status: 'authenticated' });
  expect(await subscribe(sender, r, 0)).toMatchObject({ status: 'subscribed' });
  expect(await subscribe(recipient, r, 1)).toMatchObject({ status: 'subscribed' });

  const delivered: string[] = [];
  let finishDelivery!: () => void;
  const deliveryComplete = new Promise<void>(resolve => { finishDelivery = resolve; });
  let finishAcceptances!: () => void;
  const acceptancesComplete = new Promise<void>(resolve => { finishAcceptances = resolve; });
  let acceptedStatuses = 0;
  sender.socket.on('mux-delivery-status', status => {
    if (status.status === 'accepted' && status.roomId === r.roomId) {
      acceptedStatuses += 1;
      if (acceptedStatuses === 2) finishAcceptances();
    }
  });
  recipient.socket.on('mux-envelope', (frame, accept) => {
    delivered.push(frame.id);
    if (delivered.length === 1) {
      accept({ outcome: 'retryable', roomId: frame.roomId, id: frame.id, claimId: frame.claimId,
        connectionGeneration: frame.connectionGeneration, subscriptionNonce: frame.subscriptionNonce });
    } else {
      accept({ outcome: 'accepted', roomId: frame.roomId, id: frame.id, claimId: frame.claimId,
        connectionGeneration: frame.connectionGeneration, subscriptionNonce: frame.subscriptionNonce });
    }
    if (delivered.length === 3) finishDelivery();
  });

  const send = (opaque: string) => ack(sender.socket, 'mux-send-message', { version: 1, roomId: r.roomId,
    envelope: { ...envelope, data: { opaque } },
    ...sender.proof('relay:message', { conversationId: r.roomId, routingAddress: r.routes[0], peerRoutingAddress: r.routes[1], connectionGeneration: sender.socket.id }) });
  const priorLease = process.env.K3NCRYPT_TEST_MUX_MAILBOX_LEASE_MS;
  process.env.K3NCRYPT_TEST_MUX_MAILBOX_LEASE_MS = '100';
  try {
    const first = await send('fifo-first');
    const second = await send('fifo-second');
    expect(first).toMatchObject({ status: 'stored' });
    expect(second).toMatchObject({ status: 'stored' });
    let rejectDelivery!: (error: Error) => void;
    const deliveryFailed = new Promise<never>((_, reject) => { rejectDelivery = reject; });
    const timeout = setTimeout(() => rejectDelivery(new Error('Mailbox retry did not complete.')), 3_000);
    timeout.unref?.();
    await Promise.race([Promise.all([deliveryComplete, acceptancesComplete]), deliveryFailed]);
    clearTimeout(timeout);
    expect(delivered).toEqual([first.id, first.id, second.id]);
    expect(await db.countOfflineMessages({ mailbox: r.routes[1], channel: r.roomId })).toBe(0);
  } finally {
    if (priorLease === undefined) delete process.env.K3NCRYPT_TEST_MUX_MAILBOX_LEASE_MS;
    else process.env.K3NCRYPT_TEST_MUX_MAILBOX_LEASE_MS = priorLease;
  }
});

// K3-601: the message on its way when the shared connection drops. The relay used to keep it, and everything behind it in
// that chat, until its 30 s lease ended, although the same device was back within a second.
it('delivers a message whose answer was lost in a drop as soon as the device is back, then the ones behind it', async () => {
  process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true';
  const r = await room(); const sender = await peer(); const first = await peer();
  for (const p of [sender, first]) expect(await authenticate(p)).toMatchObject({ status: 'authenticated' });
  expect(await subscribe(sender, r, 0)).toMatchObject({ status: 'subscribed' });
  expect(await subscribe(first, r, 1)).toMatchObject({ status: 'subscribed' });
  const statuses: string[] = [];
  sender.socket.on('mux-delivery-status', status => { statuses.push(status.id); });
  const send = (opaque: string) => ack(sender.socket, 'mux-send-message', { version: 1, roomId: r.roomId,
    envelope: { ...envelope, data: { opaque } },
    ...sender.proof('relay:message', { conversationId: r.roomId, routingAddress: r.routes[0], peerRoutingAddress: r.routes[1], connectionGeneration: sender.socket.id }) });
  const lost = new Promise<RecordResponse>(resolve => first.socket.once('mux-envelope', frame => { first.socket.disconnect(); resolve(frame); }));
  const one = await send('in-flight'); const two = await send('behind-it');
  expect(await lost).toMatchObject({ id: one.id });

  const back = await peer(first);
  expect(await authenticate(back)).toMatchObject({ status: 'authenticated' });
  const subscribed = await subscribe(back, r, 1);
  const startedAt = Date.now(); const delivered: string[] = [];
  const complete = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Only ${delivered.length} of 2 messages came back.`)), 3_000);
    back.socket.on('mux-envelope', (frame, accept) => {
      delivered.push(frame.id);
      accept({ outcome: 'accepted', roomId: frame.roomId, id: frame.id, claimId: frame.claimId,
        connectionGeneration: frame.connectionGeneration, subscriptionNonce: frame.subscriptionNonce });
      if (delivered.length === 2) { clearTimeout(timeout); resolve(); }
    });
  });
  expect(await ack(back.socket, 'mux-mailbox-replay', { version: 1, roomId: r.roomId,
    connectionGeneration: back.socket.id, subscriptionNonce: subscribed.subscriptionNonce })).toMatchObject({ status: 'accepted' });
  await complete;
  expect(Date.now() - startedAt).toBeLessThan(3_000);
  expect(delivered).toEqual([one.id, two.id]);
  for (let i = 0; i < 100 && statuses.length < 2; i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  expect(statuses).toEqual([one.id, two.id]);
  expect(await db.countOfflineMessages({ mailbox: r.routes[1], channel: r.roomId })).toBe(0);
});

it('retries after losing the FIFO-head claim race when another pending row remains', async () => {
  process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true';
  const r = await room(); const sender = await peer(); const recipient = await peer();
  for (const p of [sender, recipient]) expect(await authenticate(p)).toMatchObject({ status: 'authenticated' });
  expect(await subscribe(sender, r, 0)).toMatchObject({ status: 'subscribed' });
  expect(await subscribe(recipient, r, 1)).toMatchObject({ status: 'subscribed' });

  const originalClaim = db.claimOfflineMessage;
  let loseFirstClaim = true;
  const claim = jest.spyOn(db, 'claimOfflineMessage').mockImplementation(async (...args) => {
    if (loseFirstClaim) { loseFirstClaim = false; return undefined; }
    return originalClaim(...args);
  });
  try {
    const accepted = new Promise<void>(resolve => sender.socket.once('mux-delivery-status', status => {
      if (status.status === 'accepted' && status.roomId === r.roomId) resolve();
    }));
    const received = new Promise<RecordResponse>(resolve => recipient.socket.once('mux-envelope', (frame, accept) => {
      accept({ outcome: 'accepted', roomId: frame.roomId, id: frame.id, claimId: frame.claimId,
        connectionGeneration: frame.connectionGeneration, subscriptionNonce: frame.subscriptionNonce });
      resolve(frame);
    }));
    const sent = await ack(sender.socket, 'mux-send-message', { version: 1, roomId: r.roomId, envelope,
      ...sender.proof('relay:message', { conversationId: r.roomId, routingAddress: r.routes[0], peerRoutingAddress: r.routes[1], connectionGeneration: sender.socket.id }) });
    expect(sent).toMatchObject({ status: 'stored' });
    expect(await received).toMatchObject({ id: sent.id, roomId: r.roomId });
    await accepted;
    expect(await db.countOfflineMessages({ mailbox: r.routes[1], channel: r.roomId })).toBe(0);
    expect(claim).toHaveBeenCalledTimes(3); // race miss, successful claim, then empty-mailbox probe
  } finally { claim.mockRestore(); }
});

it('ejects an actively revoked Mux device, rejects its reconnect, and preserves another device', async () => {
  process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true';
  const r = await room(); const revoked = await peer(); const legitimate = await peer();
  for (const p of [revoked, legitimate]) expect(await authenticate(p)).toMatchObject({ status: 'authenticated' });
  expect(await subscribe(revoked, r, 0)).toMatchObject({ status: 'subscribed' });
  expect(await subscribe(legitimate, r, 1)).toMatchObject({ status: 'subscribed' });

  const oldRecord = records.get(revoked.deviceId)!;
  records.set(revoked.deviceId, { ...oldRecord, state: 'revoked', trustEpoch: oldRecord.trustEpoch + 1 });
  const disconnected = new Promise<void>(resolve => revoked.socket.once('disconnect', () => resolve()));
  revokeMuxDeviceSubscriptions(revoked.accountIdentityReference, revoked.deviceId);
  await disconnected;
  expect(revoked.server.muxSubscriptions?.size ?? 0).toBe(0);
  expect(legitimate.socket.connected).toBe(true);
  expect(legitimate.server.muxSubscriptions?.has(r.roomId)).toBe(true);

  const reconnect = await peer({ deviceId: revoked.deviceId, accountIdentityReference: revoked.accountIdentityReference });
  expect(await authenticate(reconnect)).toHaveProperty('error');
  expect(reconnect.server.muxSubscriptions?.size ?? 0).toBe(0);

  // Revoking one device does not revoke the independently authorized peer.
  expect(await ack(legitimate.socket, 'mux-send-message', { version: 1, roomId: r.roomId, envelope,
    ...legitimate.proof('relay:message', { conversationId: r.roomId, routingAddress: r.routes[1], peerRoutingAddress: r.routes[0], connectionGeneration: legitimate.socket.id }) }))
    .toMatchObject({ status: 'stored' });
});

it('rechecks revocation after a mailbox claim, withholding delivery and preserving the claimed message', async () => {
  process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true';
  const r = await room(); const recipient = await peer(); const sender = await peer();
  for (const p of [recipient, sender]) expect(await authenticate(p)).toMatchObject({ status: 'authenticated' });
  expect(await subscribe(recipient, r, 0)).toMatchObject({ status: 'subscribed' });
  expect(await subscribe(sender, r, 1)).toMatchObject({ status: 'subscribed' });

  const originalClaim = db.claimOfflineMessage;
  let resolveClaimStarted!: () => void;
  const claimStarted = new Promise<void>(resolve => { resolveClaimStarted = resolve; });
  let releaseClaim!: () => void;
  const claimGate = new Promise<void>(resolve => { releaseClaim = resolve; });
  let claimedMessage: Record<string, unknown> | undefined;
  jest.spyOn(db, 'claimOfflineMessage').mockImplementation(async (...args) => {
    const claimed = await originalClaim(...args);
    if (claimed && typeof claimed === 'object') {
      claimedMessage = claimed as Record<string, unknown>;
      resolveClaimStarted();
      await claimGate;
      // Expire the test lease on return so retryability can be proved without
      // waiting for the production mailbox lease interval.
      claimedMessage.claimedUntil = new Date(Date.now() - 1);
    }
    return claimed;
  });
  const ackOffline = jest.spyOn(db, 'ackOfflineMessage');
  let deliveries = 0;
  recipient.socket.on('mux-envelope', (frame, accept) => {
    deliveries += 1;
    accept({ outcome: 'accepted', roomId: frame.roomId, id: frame.id, claimId: frame.claimId,
      connectionGeneration: frame.connectionGeneration, subscriptionNonce: frame.subscriptionNonce });
  });
  const sent = await ack(sender.socket, 'mux-send-message', { version: 1, roomId: r.roomId, envelope,
    ...sender.proof('relay:message', { conversationId: r.roomId, routingAddress: r.routes[1], peerRoutingAddress: r.routes[0], connectionGeneration: sender.socket.id }) });
  expect(sent).toMatchObject({ status: 'stored' });
  await claimStarted;

  const oldRecord = records.get(recipient.deviceId)!;
  records.set(recipient.deviceId, { ...oldRecord, state: 'revoked', trustEpoch: oldRecord.trustEpoch + 1 });
  const disconnected = new Promise<void>(resolve => recipient.socket.once('disconnect', () => resolve()));
  revokeMuxDeviceSubscriptions(recipient.accountIdentityReference, recipient.deviceId);
  releaseClaim();
  await disconnected;
  await new Promise<void>(resolve => setImmediate(resolve));

  expect(deliveries).toBe(0);
  expect(ackOffline).not.toHaveBeenCalled();
  expect(claimedMessage).toBeDefined();
  const retry = await originalClaim<{ id: string; envelope: unknown; mailbox: string; channel: string; claimId: string }>(
    r.routes[0], r.roomId, new Date(Date.now() + 30_000), randomUUID());
  expect(retry).toMatchObject({ id: sent.id, envelope, mailbox: r.routes[0], channel: r.roomId });
  await db.ackOfflineMessage(retry!.id, r.routes[0], r.roomId, retry!.claimId);
});

it.each([
  ['inactive', 'revoked'],
  ['stale epoch', 'active-stale-epoch'],
])('allows Mux takeover from an authoritatively %s incumbent', async (_label, condition) => {
  process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true';
  const r = await room(); const incumbent = await peer();
  expect(await authenticate(incumbent)).toMatchObject({ status: 'authenticated' });
  expect(await subscribe(incumbent, r, 0)).toMatchObject({ status: 'subscribed' });
  const oldRecord = records.get(incumbent.deviceId)!;
  records.set(incumbent.deviceId, condition === 'revoked'
    ? { ...oldRecord, state: 'revoked', trustEpoch: oldRecord.trustEpoch + 1 }
    : { ...oldRecord, trustEpoch: oldRecord.trustEpoch + 1 });

  const replacement = await peer();
  expect(await authenticate(replacement)).toMatchObject({ status: 'authenticated' });
  expect(await subscribe(replacement, r, 0)).toMatchObject({ status: 'subscribed' });
  expect(muxRoomOwner(r.roomId, r.routes[0])).toBe(replacement.server);
  expect(incumbent.server.muxSubscriptions?.has(r.roomId)).toBe(false);
});

it('fails closed when incumbent authorization is unavailable during Mux takeover', async () => {
  process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true';
  const r = await room(); const incumbent = await peer(); const replacement = await peer();
  expect(await authenticate(incumbent)).toMatchObject({ status: 'authenticated' });
  expect(await subscribe(incumbent, r, 0)).toMatchObject({ status: 'subscribed' });
  expect(await authenticate(replacement)).toMatchObject({ status: 'authenticated' });
  authorizationReadUnavailableFor = incumbent.deviceId;

  expect(await subscribe(replacement, r, 0)).toHaveProperty('error');
  expect(muxRoomOwner(r.roomId, r.routes[0])).toBe(incumbent.server);
  expect(replacement.server.muxSubscriptions?.has(r.roomId)).toBe(false);
});

it('releases the per-room ownership lock after an operation throws', async () => {
  const roomId = randomUUID(); const address = randomUUID();
  await expect(withRoomOwnershipLock(roomId, address, async () => { throw new Error('injected owner-operation failure'); }))
    .rejects.toThrow('injected owner-operation failure');
  await expect(withRoomOwnershipLock(roomId, address, async () => 'acquired')).resolves.toBe('acquired');
});

it('preserves an unrelated valid Mux subscription while taking over a stale room owner', async () => {
  process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true';
  const contested = await room(); const background = await room(); const incumbent = await peer(); const replacement = await peer();
  expect(await authenticate(incumbent)).toMatchObject({ status: 'authenticated' });
  expect(await subscribe(incumbent, contested, 0)).toMatchObject({ status: 'subscribed' });
  expect(await authenticate(replacement)).toMatchObject({ status: 'authenticated' });
  expect(await subscribe(replacement, background, 0)).toMatchObject({ status: 'subscribed' });
  const oldRecord = records.get(incumbent.deviceId)!;
  records.set(incumbent.deviceId, { ...oldRecord, state: 'revoked', trustEpoch: oldRecord.trustEpoch + 1 });

  expect(await subscribe(replacement, contested, 0)).toMatchObject({ status: 'subscribed' });
  expect(replacement.server.muxSubscriptions?.has(background.roomId)).toBe(true);
  expect(replacement.server.muxSubscriptions?.has(contested.roomId)).toBe(true);
  expect(muxRoomOwner(background.roomId, background.routes[0])).toBe(replacement.server);
  expect(muxRoomOwner(contested.roomId, contested.routes[0])).toBe(replacement.server);
});

it('rejects takeover of an active legacy mailbox by a different device even with room credentials', async () => {
  process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true';
  const r = await room(); const incumbent = await peer(); const contender = await peer();
  expect(await legacyJoin(incumbent, r, 0)).toMatchObject({ status: 'accepted' });
  expect(await authenticate(contender)).toMatchObject({ status: 'authenticated' });
  expect(await subscribe(contender, r, 0)).toHaveProperty('error');
  expect(getClients().getSIDByIDs(r.routes[0], r.roomId)?.sid).toBe(incumbent.socket.id);
  expect(contender.server.muxSubscriptions?.has(r.roomId)).toBe(false);
});

it('fences old legacy acknowledgement handlers after authenticated same-device takeover', async () => {
  process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true';
  const r = await room(); const old = await peer();
  expect(await legacyJoin(old, r, 0)).toMatchObject({ status: 'accepted' });
  const next = await peer({ deviceId: old.deviceId, accountIdentityReference: old.accountIdentityReference });
  expect(await authenticate(next)).toMatchObject({ status: 'authenticated' });
  expect(await subscribe(next, r, 0)).toMatchObject({ status: 'subscribed' });
  const spy = jest.spyOn(db, 'ackOfflineMessage');
  const received = old.server.listeners('received')[0] as (payload: object) => Promise<void>;
  await received({ id: randomUUID(), claimId: randomUUID() });
  expect(spy).not.toHaveBeenCalled(); spy.mockRestore();
});


it('hands one recipient from Mux back to authenticated legacy without removing other background subscriptions', async () => {
  process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true';
  const r = await room(); const background = await room(); const mux = await peer();
  expect(await authenticate(mux)).toMatchObject({ status: 'authenticated' });
  expect(await subscribe(mux, r, 0)).toMatchObject({ status: 'subscribed' });
  expect(await subscribe(mux, background, 0)).toMatchObject({ status: 'subscribed' });
  const legacy = await peer({ deviceId: mux.deviceId, accountIdentityReference: mux.accountIdentityReference });
  expect(await legacyJoin(legacy, r, 0)).toMatchObject({ status: 'accepted' });
  expect(mux.server.muxSubscriptions?.has(r.roomId)).toBe(false);
  expect(mux.server.muxSubscriptions?.has(background.roomId)).toBe(true);
  expect(getClients().getSIDByIDs(r.routes[0], r.roomId)?.sid).toBe(legacy.socket.id);
  expect(await ack(mux.socket, 'mux-send-message', { version: 1, roomId: r.roomId, envelope,
    ...mux.proof('relay:message', { conversationId: r.roomId, routingAddress: r.routes[0], peerRoutingAddress: r.routes[1], connectionGeneration: mux.socket.id }) })).toHaveProperty('error');
});

it('hands Bob to Mux independently while Alice retains exclusive legacy ownership and both directions receive exactly once', async () => {
  process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true';
  const r = await room(); const alice = await peer(); const oldBob = await peer();
  expect(await legacyJoin(alice, r, 0)).toMatchObject({ status: 'accepted' });
  expect(await legacyJoin(oldBob, r, 1)).toMatchObject({ status: 'accepted' });
  const bob = await peer({ deviceId: oldBob.deviceId, accountIdentityReference: oldBob.accountIdentityReference });
  expect(await authenticate(bob)).toMatchObject({ status: 'authenticated' });
  expect(await subscribe(bob, r, 1)).toMatchObject({ status: 'subscribed' });
  expect(getClients().getSIDByIDs(r.routes[1], r.roomId)).toBeFalsy();
  expect(getClients().getSIDByIDs(r.routes[0], r.roomId)?.sid).toBe(alice.socket.id);
  let muxAcceptances = 0; let legacyAcceptances = 0;
  const muxReceived = new Promise<void>(resolve => bob.socket.once('mux-envelope', (frame, accept) => {
    muxAcceptances++; accept({ outcome: 'accepted', roomId: frame.roomId, id: frame.id, claimId: frame.claimId,
      connectionGeneration: frame.connectionGeneration, subscriptionNonce: frame.subscriptionNonce }); resolve();
  }));
  const aliceStatus = new Promise<void>(resolve => alice.socket.once('delivered', () => resolve()));
  expect(await ack(alice.socket, 'chat-message', { envelope, recipientRoutingId: r.routes[1],
    ...alice.proof('relay:message', { conversationId: r.roomId }) })).toHaveProperty('id');
  await muxReceived; await aliceStatus;
  const legacyReceived = new Promise<void>(resolve => alice.socket.once('chat-message', (_frame, accept) => {
    legacyAcceptances++; accept({ accepted: true }); resolve();
  }));
  const bobStatus = new Promise<void>(resolve => bob.socket.once('mux-delivery-status', frame => { if (frame.status === 'accepted') resolve(); }));
  expect(await ack(bob.socket, 'mux-send-message', { version: 1, roomId: r.roomId, envelope: { ...envelope, data: { opaque: 'return-ciphertext' } },
    ...bob.proof('relay:message', { conversationId: r.roomId, routingAddress: r.routes[1], peerRoutingAddress: r.routes[0], connectionGeneration: bob.socket.id }) })).toMatchObject({ status: 'stored' });
  await legacyReceived; await bobStatus;
  expect([muxAcceptances, legacyAcceptances]).toEqual([1, 1]);
  expect(await db.countOfflineMessages({ channel: r.roomId })).toBe(0);
});

it('notifies both existing transport wrappers after authenticated handoff and removes obsolete feature hints', async () => {
  process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true';
  const r = await room(); const alice = await peer(); const oldBob = await peer();
  expect(await legacyJoin(alice, r, 0)).toMatchObject({ status: 'accepted' });
  expect(await legacyJoin(oldBob, r, 1)).toMatchObject({ status: 'accepted' });
  const bob = await peer({ deviceId: oldBob.deviceId, accountIdentityReference: oldBob.accountIdentityReference });
  expect(await authenticate(bob)).toMatchObject({ status: 'authenticated' });
  const legacyHint = new Promise<RecordResponse>(resolve => alice.socket.once('on-alice-join', resolve));
  expect(await subscribe(bob, r, 1)).toMatchObject({ status: 'subscribed' });
  expect(await legacyHint).toMatchObject({ protocolFeatures: ['room-message-v1', 'room-call-signal-v2'] });
  const aliceMux = await peer({ deviceId: alice.deviceId, accountIdentityReference: alice.accountIdentityReference });
  expect(await authenticate(aliceMux)).toMatchObject({ status: 'authenticated' });
  const muxHint = new Promise<RecordResponse>(resolve => bob.socket.once('mux-peer-subscription', resolve));
  expect(await subscribe(aliceMux, r, 0)).toMatchObject({ status: 'subscribed' });
  expect(await muxHint).toMatchObject({ roomId: r.roomId, connectionGeneration: bob.socket.id,
    subscriptionNonce: bob.server.muxSubscriptions?.get(r.roomId)?.nonce, peerRoutingAddress: r.routes[0], peerFeatures: ['room-message-v1', 'room-call-signal-v2'] });
  const aliceLegacy = await peer({ deviceId: alice.deviceId, accountIdentityReference: alice.accountIdentityReference });
  const removal = new Promise<RecordResponse>(resolve => bob.socket.once('mux-peer-subscription', resolve));
  expect(await legacyJoin(aliceLegacy, r, 0)).toMatchObject({ status: 'accepted' });
  expect(await removal).toMatchObject({ roomId: r.roomId, peerFeatures: [] });
});
it('withholds peer hints from stale owners, wrong rooms and rejected subscriptions', async () => {
  process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true';
  const r = await room(); const other = await room(); const alice = await peer(); const bob = await peer();
  expect(await legacyJoin(alice, r, 0)).toMatchObject({ status: 'accepted' });
  expect(await authenticate(bob)).toMatchObject({ status: 'authenticated' });
  expect(await subscribe(bob, r, 1)).toMatchObject({ status: 'subscribed' });
  const emit = jest.spyOn(bob.server, 'emit'); emit.mockClear();
  expect(await notifyRoomPeerFeatures(alice.server, other.roomId, r.routes[0], relay)).toEqual([]);
  const contender = await peer(); expect(await authenticate(contender)).toMatchObject({ status: 'authenticated' });
  expect(await subscribe(contender, r, 0)).toHaveProperty('error');
  records.get(alice.deviceId)!.state = 'revoked';
  expect(await notifyRoomPeerFeatures(alice.server, r.roomId, r.routes[0], relay)).toEqual([]);
  expect(emit).not.toHaveBeenCalled(); emit.mockRestore();
});

it('routes existing encrypted call signaling across independently owned mailboxes without cross-room delivery', async () => {
  process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true';
  const r = await room(); const other = await room(); const alice = await peer(); const bob = await peer();
  const carrier = alice.proof('relay:message');
  expect(await ack(alice.socket, 'chat-join', { userID: r.routes[0], channelID: r.roomId, controlCapability: r.controlCapability,
    routingProof: r.proofs[0], deviceAuthorizationProof: carrier.deviceAuthorizationProof, proofNonce: carrier.proofNonce,
    protocolFeatures: ['room-message-v1', 'room-call-signal-v2'] })).toMatchObject({ status: 'accepted' });
  expect(await authenticate(bob)).toMatchObject({ status: 'authenticated' });
  expect(await subscribe(bob, r, 1)).toMatchObject({ status: 'subscribed' });
  const muxSignal = new Promise<RecordResponse>(resolve => bob.socket.once('mux-call-signal', resolve));
  expect(await ack(alice.socket, 'webrtc-signal', { envelope, ...alice.proof('relay:signal', { conversationId: r.roomId }) })).toMatchObject({ status: 'ok' });
  expect(await muxSignal).toMatchObject({ roomId: r.roomId, senderRoutingAddress: r.routes[0], recipientRoutingAddress: r.routes[1], envelope });
  const legacySignal = new Promise<RecordResponse>(resolve => alice.socket.once('webrtc-session-description', resolve));
  expect(await ack(bob.socket, 'mux-send-signal', { version: 1, roomId: r.roomId, envelope,
    ...bob.proof('relay:signal', { conversationId: r.roomId, routingAddress: r.routes[1], peerRoutingAddress: r.routes[0], connectionGeneration: bob.socket.id }) })).toMatchObject({ status: 'routed' });
  expect(await legacySignal).toMatchObject({ envelope });
  expect(await ack(bob.socket, 'mux-send-signal', { version: 1, roomId: other.roomId, envelope,
    ...bob.proof('relay:signal', { conversationId: other.roomId, routingAddress: other.routes[1], peerRoutingAddress: other.routes[0], connectionGeneration: bob.socket.id }) })).toHaveProperty('error');
});

it('fences repeated same-device transitions and rejects stale Mux signal handlers', async () => {
  process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true';
  const r = await room(); const old = await peer();
  expect(await legacyJoin(old, r, 0)).toMatchObject({ status: 'accepted' });
  const identity = { deviceId: old.deviceId, accountIdentityReference: old.accountIdentityReference };
  for (let i = 0; i < 12; i += 1) {
    const mux = await peer(identity); expect(await authenticate(mux)).toMatchObject({ status: 'authenticated' });
    expect(await subscribe(mux, r, 0)).toMatchObject({ status: 'subscribed' });
    expect(getClients().getSIDByIDs(r.routes[0], r.roomId)).toBeFalsy();
    const legacy = await peer(identity); expect(await legacyJoin(legacy, r, 0)).toMatchObject({ status: 'accepted' });
    expect(mux.server.muxSubscriptions?.has(r.roomId)).toBe(false);
    expect(getClients().getSIDByIDs(r.routes[0], r.roomId)?.sid).toBe(legacy.socket.id);
    expect(await ack(mux.socket, 'mux-send-signal', { version: 1, roomId: r.roomId, envelope,
      ...mux.proof('relay:signal', { conversationId: r.roomId, routingAddress: r.routes[0], peerRoutingAddress: r.routes[1], connectionGeneration: mux.socket.id }) })).toHaveProperty('error');
  }
});

it('does not accept a stale legacy live ACK and wakes the replacement Mux recipient', async () => {
  process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true';
  const r = await room(); const sender = await peer(); const old = await peer();
  expect(await legacyJoin(sender, r, 0)).toMatchObject({ status: 'accepted' });
  expect(await legacyJoin(old, r, 1)).toMatchObject({ status: 'accepted' });
  const pending = new Promise<(value: object) => void>(resolve => {
    jest.spyOn(old.server, 'emit').mockImplementation((event, ...args) => {
      if (event === 'chat-message') resolve(args[1] as (value: object) => void);
      return true;
    });
  });
  const sending = ack(sender.socket, 'chat-message', { envelope, recipientRoutingId: r.routes[1], ...sender.proof('relay:message', { conversationId: r.roomId }) });
  const staleAccept = await pending;
  const next = await peer({ deviceId: old.deviceId, accountIdentityReference: old.accountIdentityReference });
  expect(await authenticate(next)).toMatchObject({ status: 'authenticated' });
  expect(await subscribe(next, r, 1)).toMatchObject({ status: 'subscribed' });
  let accepted = 0;
  const delivered = new Promise<void>(resolve => next.socket.once('mux-envelope', (frame, accept) => {
    accepted++; accept({ outcome: 'accepted', roomId: frame.roomId, id: frame.id, claimId: frame.claimId,
      connectionGeneration: frame.connectionGeneration, subscriptionNonce: frame.subscriptionNonce }); resolve();
  }));
  staleAccept({ accepted: true });
  expect(await sending).toMatchObject({ stored: true });
  await delivered;
  expect(accepted).toBe(1);
  jest.mocked(old.server.emit).mockRestore();
});

// K3-106 (independent check, finding 3): the long-lived static TURN login is issued only on the authorized path.
describe('K3-106 call relay credentials are issued only to a proven room owner', () => {
  const STATIC = { K3NCRYPT_TURN_STATIC_URLS: 'turn:relay.example:3478?transport=udp', K3NCRYPT_TURN_STATIC_USERNAME: 'fixture-user', K3NCRYPT_TURN_STATIC_CREDENTIAL: 'fixture-credential' };
  const saved = Object.fromEntries(Object.keys(STATIC).map(k => [k, process.env[k]]));
  beforeEach(() => { process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true'; Object.assign(process.env, STATIC); });
  afterAll(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const issued = [{ urls: ['turn:relay.example:3478?transport=udp'], username: 'fixture-user', credential: 'fixture-credential' }];
  const legacyAsk = (p: Awaited<ReturnType<typeof peer>>, conversationId: string, operation = 'relay:signal') =>
    ack(p.socket, 'call-relay-credentials', { version: 1, ...p.proof(operation, { conversationId }) });
  const muxAsk = (p: Awaited<ReturnType<typeof peer>>, r: Awaited<ReturnType<typeof room>>, side: number, operation = 'relay:signal') =>
    ack(p.socket, 'mux-call-relay-credentials', { version: 1, roomId: r.roomId,
      ...p.proof(operation, { conversationId: r.roomId, routingAddress: r.routes[side], peerRoutingAddress: r.routes[1 - side], connectionGeneration: p.socket.id }) });

  it('legacy: issues to the joined owner; refuses a socket that has not joined, a proof for another room, the wrong operation and a revoked device', async () => {
    const r = await room(); const alice = await peer(); const stranger = await peer();
    expect(await legacyJoin(alice, r, 0)).toMatchObject({ status: 'accepted' });
    expect(await legacyAsk(alice, r.roomId)).toEqual({ status: 'ok', iceServers: issued, ttlSeconds: 600 });
    for (const refused of [await legacyAsk(stranger, r.roomId), await legacyAsk(alice, randomUUID()), await legacyAsk(alice, r.roomId, 'relay:message')]) {
      expect(refused).toHaveProperty('error'); expect(refused).not.toHaveProperty('iceServers');
    }
    records.get(alice.deviceId)!.state = 'revoked';
    const revoked = await legacyAsk(alice, r.roomId);
    expect(revoked).toHaveProperty('error'); expect(revoked).not.toHaveProperty('iceServers');
  });

  it('Mux: issues to the subscribed owner; refuses an unsubscribed room, the wrong operation and a revoked device', async () => {
    const r = await room(); const other = await room(); const alice = await peer();
    expect(await authenticate(alice)).toMatchObject({ status: 'authenticated' });
    expect(await subscribe(alice, r, 0)).toMatchObject({ status: 'subscribed' });
    expect(await muxAsk(alice, r, 0)).toMatchObject({ status: 'ok', roomId: r.roomId, iceServers: issued });
    for (const refused of [await muxAsk(alice, other, 0), await muxAsk(alice, r, 0, 'relay:message')]) {
      expect(refused).toHaveProperty('error'); expect(refused).not.toHaveProperty('iceServers');
    }
    records.get(alice.deviceId)!.state = 'revoked';
    // A revoked device's Mux socket is invalidated and disconnected: no acknowledgement, so no TURN login either.
    const revoked = await muxAsk(alice, r, 0).catch(() => ({ error: 'disconnected' }));
    expect(revoked).toHaveProperty('error'); expect(revoked).not.toHaveProperty('iceServers');
  });
});

// K3-308 relay reader (ADR 0010): the feature hint, the optional signed request and the global off switch.
describe('K3-308 relay reader', () => {
  const FEATURE = 'session-repair-auth-v1';
  const signed = { canonicalUnsignedJson: '{"purpose":"k3ncrypt:session-repair-request:v1","version":1}', signature: 'c2lnbmF0dXJl' };
  const legacyJoinWith = (p: Awaited<ReturnType<typeof peer>>, r: Awaited<ReturnType<typeof room>>, side: number, protocolFeatures: string[]) => {
    const carrier = p.proof('relay:message');
    return ack(p.socket, 'chat-join', { userID: r.routes[side], channelID: r.roomId, controlCapability: r.controlCapability,
      routingProof: r.proofs[side], deviceAuthorizationProof: carrier.deviceAuthorizationProof, proofNonce: carrier.proofNonce, protocolFeatures });
  };
  const subscribeWith = (p: Awaited<ReturnType<typeof peer>>, r: Awaited<ReturnType<typeof room>>, side: number, protocolFeatures: string[]) => ack(p.socket, 'mux-subscribe', {
    version: 1, roomId: r.roomId, routingAddress: r.routes[side], peerRoutingAddress: r.routes[1 - side],
    controlCapability: r.controlCapability, routingProof: r.proofs[side], connectionGeneration: p.socket.id, protocolFeatures,
    ...p.proof('relay:subscribe', { conversationId: r.roomId, routingAddress: r.routes[side], peerRoutingAddress: r.routes[1 - side], connectionGeneration: p.socket.id }),
  });
  const legacyRequest = (p: Awaited<ReturnType<typeof peer>>, r: Awaited<ReturnType<typeof room>>, extra: object = {}) =>
    ack(p.socket, 'session-repair-request', { version: 1, ...p.proof('relay:signal', { conversationId: r.roomId }), ...extra });
  const muxRequest = (p: Awaited<ReturnType<typeof peer>>, r: Awaited<ReturnType<typeof room>>, side: number, extra: object = {}) =>
    ack(p.socket, 'mux-session-repair-request', { version: 1, roomId: r.roomId,
      ...p.proof('relay:signal', { conversationId: r.roomId, routingAddress: r.routes[side], peerRoutingAddress: r.routes[1 - side], connectionGeneration: p.socket.id }), ...extra });
  const savedSwitch = process.env.SESSION_REPAIR_FORWARDING;
  beforeEach(() => { process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true'; delete process.env.SESSION_REPAIR_FORWARDING; });
  afterAll(() => { if (savedSwitch === undefined) delete process.env.SESSION_REPAIR_FORWARDING; else process.env.SESSION_REPAIR_FORWARDING = savedSwitch; });

  it('accepts the feature hint on a legacy join and a Mux subscribe, and still rejects an unknown feature on both', async () => {
    const r = await room(); const alice = await peer(); const bob = await peer();
    expect(await legacyJoinWith(alice, r, 0, ['room-message-v1', 'room-call-signal-v2', FEATURE])).toMatchObject({ status: 'accepted' });
    expect(await authenticate(bob)).toMatchObject({ status: 'authenticated' });
    expect(await subscribeWith(bob, r, 1, ['room-message-v1', 'room-call-signal-v2', FEATURE])).toMatchObject({ status: 'subscribed' });
    const other = await room(); const carol = await peer(); const dave = await peer();
    expect(await legacyJoinWith(carol, other, 0, ['room-message-v1', 'unknown-feature-v9'])).toHaveProperty('error');
    expect(await authenticate(dave)).toMatchObject({ status: 'authenticated' });
    expect(await subscribeWith(dave, other, 1, ['room-message-v1', 'unknown-feature-v9'])).toHaveProperty('error');
  });

  it('forwards a legacy request unchanged with and without the signed request', async () => {
    const r = await room(); const alice = await peer(); const bob = await peer();
    expect(await legacyJoin(alice, r, 0)).toMatchObject({ status: 'accepted' });
    expect(await legacyJoin(bob, r, 1)).toMatchObject({ status: 'accepted' });
    let received = new Promise<RecordResponse>(resolve => bob.socket.once('session-repair-requested', resolve));
    expect(await legacyRequest(alice, r)).toMatchObject({ status: 'ok', forwarded: true });
    expect(await received).toEqual({ roomId: r.roomId });
    received = new Promise<RecordResponse>(resolve => bob.socket.once('session-repair-requested', resolve));
    expect(await legacyRequest(alice, r, { authenticatedRequest: signed })).toMatchObject({ status: 'ok', forwarded: true });
    expect(await received).toEqual({ roomId: r.roomId, authenticatedRequest: signed });
  });

  it('forwards a Mux request unchanged with and without the signed request', async () => {
    const r = await room(); const alice = await peer(); const bob = await peer();
    expect(await authenticate(alice)).toMatchObject({ status: 'authenticated' });
    expect(await authenticate(bob)).toMatchObject({ status: 'authenticated' });
    expect(await subscribe(alice, r, 0)).toMatchObject({ status: 'subscribed' });
    expect(await subscribe(bob, r, 1)).toMatchObject({ status: 'subscribed' });
    const base = { version: 1, roomId: r.roomId, connectionGeneration: bob.socket.id, subscriptionNonce: bob.server.muxSubscriptions?.get(r.roomId)?.nonce };
    let received = new Promise<RecordResponse>(resolve => bob.socket.once('mux-session-repair-requested', resolve));
    expect(await muxRequest(alice, r, 0)).toMatchObject({ status: 'ok', forwarded: true });
    expect(await received).toEqual(base);
    received = new Promise<RecordResponse>(resolve => bob.socket.once('mux-session-repair-requested', resolve));
    expect(await muxRequest(alice, r, 0, { authenticatedRequest: signed })).toMatchObject({ status: 'ok', forwarded: true });
    expect(await received).toEqual({ ...base, authenticatedRequest: signed });
  });

  it('forwards across transports: legacy sender to a Mux recipient carries the signed request', async () => {
    const r = await room(); const alice = await peer(); const bob = await peer();
    expect(await legacyJoin(alice, r, 0)).toMatchObject({ status: 'accepted' });
    expect(await authenticate(bob)).toMatchObject({ status: 'authenticated' });
    expect(await subscribe(bob, r, 1)).toMatchObject({ status: 'subscribed' });
    const received = new Promise<RecordResponse>(resolve => bob.socket.once('mux-session-repair-requested', resolve));
    expect(await legacyRequest(alice, r, { authenticatedRequest: signed })).toMatchObject({ status: 'ok', forwarded: true });
    expect(await received).toMatchObject({ roomId: r.roomId, authenticatedRequest: signed });
  });

  it('passes the hint on only to a peer that advertised it itself, so an older client keeps its feature list', async () => {
    const base = ['room-message-v1', 'room-call-signal-v2'];
    // Legacy: an older client (no hint) is told only the old hints; a release-N client is told the new one.
    const r = await room(); const oldClient = await peer(); const newClient = await peer();
    expect(await legacyJoinWith(oldClient, r, 0, base)).toMatchObject({ status: 'accepted' });
    const toOld = new Promise<RecordResponse>(resolve => oldClient.socket.once('on-alice-join', resolve));
    const joined = await legacyJoinWith(newClient, r, 1, [...base, FEATURE]);
    expect(await toOld).toEqual({ protocolFeatures: base });
    expect(JSON.stringify(joined)).not.toContain(FEATURE);
    const r2 = await room(); const a = await peer(); const b = await peer();
    expect(await legacyJoinWith(a, r2, 0, [...base, FEATURE])).toMatchObject({ status: 'accepted' });
    const toA = new Promise<RecordResponse>(resolve => a.socket.once('on-alice-join', resolve));
    expect(await legacyJoinWith(b, r2, 1, [...base, FEATURE])).toMatchObject({ status: 'accepted' });
    expect(await toA).toEqual({ protocolFeatures: [...base, FEATURE] });
    // Mux: an older subscriber gets a mux-peer-subscription it can parse.
    const m = await room(); const oldMux = await peer(); const newMux = await peer();
    expect(await authenticate(oldMux)).toMatchObject({ status: 'authenticated' });
    expect(await authenticate(newMux)).toMatchObject({ status: 'authenticated' });
    expect(await subscribeWith(oldMux, m, 0, base)).toMatchObject({ status: 'subscribed' });
    const toOldMux = new Promise<RecordResponse>(resolve => oldMux.socket.once('mux-peer-subscription', resolve));
    const subscribed = await subscribeWith(newMux, m, 1, [...base, FEATURE]);
    expect(await toOldMux).toMatchObject({ peerFeatures: base });
    expect(JSON.stringify(subscribed)).not.toContain(FEATURE);
  });

  // Owner 2026-12-07 (ADR 0010 Amendment A, guard 2 = option a): no relay guard. A stale reader (any client from before
  // N, including a web tab open across the deploy) never advertises the hint, so an N+1 writer is never shown it and
  // its writer guard refuses kind 4. Real relay, both paths and both join orders; the writer advertises the hint.
  it('a stale reader (no hint advertised) gets no kind 4 from an N+1 writer; a release N reader does', async () => {
    const base = ['room-message-v1', 'room-call-signal-v2'];
    const writerFeatures = [...base, FEATURE];
    const features = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
    const guard = (peerFeatures: string[]) => mayWriteSessionStart((feature) => peerFeatures.includes(feature));
    for (const readerFeatures of [base, writerFeatures]) {
      const expected = readerFeatures.includes(FEATURE);
      // Legacy, reader first: the writer reads the reader's hints from its join answer.
      const r1 = await room(); const reader1 = await peer(); const writer1 = await peer();
      expect(await legacyJoinWith(reader1, r1, 0, readerFeatures)).toMatchObject({ status: 'accepted' });
      const joined = await legacyJoinWith(writer1, r1, 1, writerFeatures);
      expect(guard(features(joined.peerFeatures))).toBe(expected);
      // Legacy, writer first: the writer reads them from the join notice.
      const r2 = await room(); const writer2 = await peer(); const reader2 = await peer();
      expect(await legacyJoinWith(writer2, r2, 0, writerFeatures)).toMatchObject({ status: 'accepted' });
      const notice = new Promise<RecordResponse>(resolve => writer2.socket.once('on-alice-join', resolve));
      expect(await legacyJoinWith(reader2, r2, 1, readerFeatures)).toMatchObject({ status: 'accepted' });
      expect(guard(features((await notice).protocolFeatures))).toBe(expected);
      // Mux, reader first: the subscribe answer; writer first: the peer-subscription event.
      const m1 = await room(); const reader3 = await peer(); const writer3 = await peer();
      expect(await authenticate(reader3)).toMatchObject({ status: 'authenticated' });
      expect(await authenticate(writer3)).toMatchObject({ status: 'authenticated' });
      expect(await subscribeWith(reader3, m1, 0, readerFeatures)).toMatchObject({ status: 'subscribed' });
      const subscribed = await subscribeWith(writer3, m1, 1, writerFeatures);
      expect(guard(features(subscribed.peerFeatures))).toBe(expected);
      const m2 = await room(); const writer4 = await peer(); const reader4 = await peer();
      expect(await authenticate(writer4)).toMatchObject({ status: 'authenticated' });
      expect(await authenticate(reader4)).toMatchObject({ status: 'authenticated' });
      expect(await subscribeWith(writer4, m2, 0, writerFeatures)).toMatchObject({ status: 'subscribed' });
      const event = new Promise<RecordResponse>(resolve => writer4.socket.once('mux-peer-subscription', resolve));
      expect(await subscribeWith(reader4, m2, 1, readerFeatures)).toMatchObject({ status: 'subscribed' });
      expect(guard(features((await event).peerFeatures))).toBe(expected);
    }
  });

  it('forwards a Mux sender\'s signed request to a legacy recipient', async () => {
    const r = await room(); const alice = await peer(); const bob = await peer();
    expect(await authenticate(alice)).toMatchObject({ status: 'authenticated' });
    expect(await subscribe(alice, r, 0)).toMatchObject({ status: 'subscribed' });
    expect(await legacyJoin(bob, r, 1)).toMatchObject({ status: 'accepted' });
    const received = new Promise<RecordResponse>(resolve => bob.socket.once('session-repair-requested', resolve));
    expect(await muxRequest(alice, r, 0, { authenticatedRequest: signed })).toMatchObject({ status: 'ok', forwarded: true });
    expect(await received).toEqual({ roomId: r.roomId, authenticatedRequest: signed });
  });

  it('keeps the hourly forwarding limit when the signed request is present', async () => {
    const r = await room(); const alice = await peer(); const bob = await peer();
    expect(await legacyJoin(alice, r, 0)).toMatchObject({ status: 'accepted' });
    expect(await legacyJoin(bob, r, 1)).toMatchObject({ status: 'accepted' });
    for (let i = 0; i < 6; i += 1) expect(await legacyRequest(alice, r, { authenticatedRequest: signed })).toMatchObject({ status: 'ok' });
    expect(await legacyRequest(alice, r, { authenticatedRequest: signed })).toEqual({ error: 'Rate limit exceeded.' });
  });

  it('counts the 2 KB bound in UTF-8 bytes', async () => {
    const r = await room(); const alice = await peer(); const bob = await peer();
    expect(await legacyJoin(alice, r, 0)).toMatchObject({ status: 'accepted' });
    expect(await legacyJoin(bob, r, 1)).toMatchObject({ status: 'accepted' });
    // 1,000 two-byte characters = 2,000 bytes but only 1,000 UTF-16 units.
    expect(await legacyRequest(alice, r, { authenticatedRequest: { canonicalUnsignedJson: '\u00e9'.repeat(1_000), signature: 'b'.repeat(49) } })).toHaveProperty('error');
  });

  it.each(['OFF', ' off ', 'Off'])('treats SESSION_REPAIR_FORWARDING=%p as off', async (value) => {
    process.env.SESSION_REPAIR_FORWARDING = value;
    const r = await room(); const alice = await peer(); const bob = await peer();
    expect(await legacyJoin(alice, r, 0)).toMatchObject({ status: 'accepted' });
    expect(await legacyJoin(bob, r, 1)).toMatchObject({ status: 'accepted' });
    expect(await legacyRequest(alice, r)).toEqual({ status: 'ok', forwarded: false });
  });

  it('still rejects a request with a bad proof while forwarding is off (the switch is no oracle)', async () => {
    process.env.SESSION_REPAIR_FORWARDING = 'off';
    const r = await room(); const alice = await peer(); const bob = await peer();
    expect(await legacyJoin(alice, r, 0)).toMatchObject({ status: 'accepted' });
    expect(await legacyJoin(bob, r, 1)).toMatchObject({ status: 'accepted' });
    records.get(alice.deviceId)!.state = 'revoked';
    expect(await legacyRequest(alice, r)).toHaveProperty('error');
  });

  const malformed: Array<[string, unknown]> = [
    ['an extra key', { ...signed, extra: 'x' }],
    ['a missing signature', { canonicalUnsignedJson: signed.canonicalUnsignedJson }],
    ['a non-string signature', { ...signed, signature: 7 }],
    ['a non-object', 'text'],
    ['an array', [signed.canonicalUnsignedJson, signed.signature]],
    ['null', null],
    ['more than 2 KB', { canonicalUnsignedJson: 'a'.repeat(2_000), signature: 'b'.repeat(49) }],
  ];
  it.each(malformed)('rejects a signed request with %s on legacy and Mux, and forwards nothing', async (_name, authenticatedRequest) => {
    const r = await room(); const alice = await peer(); const bob = await peer();
    expect(await legacyJoin(alice, r, 0)).toMatchObject({ status: 'accepted' });
    expect(await legacyJoin(bob, r, 1)).toMatchObject({ status: 'accepted' });
    const forwarded = jest.fn(); bob.socket.on('session-repair-requested', forwarded);
    expect(await legacyRequest(alice, r, { authenticatedRequest })).toHaveProperty('error');
    const m = await room(); const carol = await peer(); const dave = await peer();
    expect(await authenticate(carol)).toMatchObject({ status: 'authenticated' });
    expect(await authenticate(dave)).toMatchObject({ status: 'authenticated' });
    expect(await subscribe(carol, m, 0)).toMatchObject({ status: 'subscribed' });
    expect(await subscribe(dave, m, 1)).toMatchObject({ status: 'subscribed' });
    dave.socket.on('mux-session-repair-requested', forwarded);
    expect(await muxRequest(carol, m, 0, { authenticatedRequest })).toHaveProperty('error');
    await new Promise<void>(resolve => setTimeout(resolve, 50));
    expect(forwarded).not.toHaveBeenCalled();
  });

  it('accepts exactly 2 KB', async () => {
    const r = await room(); const alice = await peer(); const bob = await peer();
    expect(await legacyJoin(alice, r, 0)).toMatchObject({ status: 'accepted' });
    expect(await legacyJoin(bob, r, 1)).toMatchObject({ status: 'accepted' });
    expect(await legacyRequest(alice, r, { authenticatedRequest: { canonicalUnsignedJson: 'a'.repeat(2_000), signature: 'b'.repeat(48) } })).toMatchObject({ status: 'ok', forwarded: true });
  });

  it('with SESSION_REPAIR_FORWARDING=off answers forwarded: false on legacy and Mux and forwards nothing', async () => {
    process.env.SESSION_REPAIR_FORWARDING = 'off';
    const r = await room(); const alice = await peer(); const bob = await peer();
    expect(await legacyJoin(alice, r, 0)).toMatchObject({ status: 'accepted' });
    expect(await legacyJoin(bob, r, 1)).toMatchObject({ status: 'accepted' });
    const forwarded = jest.fn(); bob.socket.on('session-repair-requested', forwarded);
    expect(await legacyRequest(alice, r, { authenticatedRequest: signed })).toEqual({ status: 'ok', forwarded: false });
    expect(await legacyRequest(alice, r)).toEqual({ status: 'ok', forwarded: false });
    const m = await room(); const carol = await peer(); const dave = await peer();
    expect(await authenticate(carol)).toMatchObject({ status: 'authenticated' });
    expect(await authenticate(dave)).toMatchObject({ status: 'authenticated' });
    expect(await subscribe(carol, m, 0)).toMatchObject({ status: 'subscribed' });
    expect(await subscribe(dave, m, 1)).toMatchObject({ status: 'subscribed' });
    dave.socket.on('mux-session-repair-requested', forwarded);
    expect(await muxRequest(carol, m, 0, { authenticatedRequest: signed })).toMatchObject({ status: 'ok', forwarded: false });
    await new Promise<void>(resolve => setTimeout(resolve, 50));
    expect(forwarded).not.toHaveBeenCalled();
  });
});

// E5 relay reader (ADR 0012): the hint only. The relay never sees a message kind, so nothing else changes here.
describe('E5 relay reader', () => {
  const FEATURE = 'message-content-v2';
  const base = ['room-message-v1', 'room-call-signal-v2'];
  const legacyJoinWith = (p: Awaited<ReturnType<typeof peer>>, r: Awaited<ReturnType<typeof room>>, side: number, protocolFeatures: string[]) => {
    const carrier = p.proof('relay:message');
    return ack(p.socket, 'chat-join', { userID: r.routes[side], channelID: r.roomId, controlCapability: r.controlCapability,
      routingProof: r.proofs[side], deviceAuthorizationProof: carrier.deviceAuthorizationProof, proofNonce: carrier.proofNonce, protocolFeatures });
  };
  const subscribeWith = async (p: Awaited<ReturnType<typeof peer>>, r: Awaited<ReturnType<typeof room>>, side: number, protocolFeatures: string[]) => {
    expect(await authenticate(p)).toMatchObject({ status: 'authenticated' });
    return ack(p.socket, 'mux-subscribe', {
      version: 1, roomId: r.roomId, routingAddress: r.routes[side], peerRoutingAddress: r.routes[1 - side],
      controlCapability: r.controlCapability, routingProof: r.proofs[side], connectionGeneration: p.socket.id, protocolFeatures,
      ...p.proof('relay:subscribe', { conversationId: r.roomId, routingAddress: r.routes[side], peerRoutingAddress: r.routes[1 - side], connectionGeneration: p.socket.id }),
    });
  };
  const features = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
  beforeEach(() => { process.env.NODE_ENV = 'development'; process.env.K3NCRYPT_MUX_MESSAGE_DELIVERY = 'true'; });

  it('shows the hint only to a peer that sent it, on both transports and in both join orders', async () => {
    const knows = [...base, FEATURE];
    for (const [first, second] of [[base, knows], [knows, base], [knows, knows], [base, base]]) {
      const both = first.includes(FEATURE) && second.includes(FEATURE);
      const legacy = await room(); const a = await peer(); const b = await peer();
      expect(await legacyJoinWith(a, legacy, 0, first)).toMatchObject({ status: 'accepted' });
      const notice = new Promise<RecordResponse>(resolve => a.socket.once('on-alice-join', resolve));
      const joined = await legacyJoinWith(b, legacy, 1, second);
      expect(features(joined.peerFeatures)).toEqual(both ? knows : base);
      expect(features((await notice).protocolFeatures)).toEqual(both ? knows : base);
      const mux = await room(); const c = await peer(); const d = await peer();
      expect(await subscribeWith(c, mux, 0, first)).toMatchObject({ status: 'subscribed' });
      const event = new Promise<RecordResponse>(resolve => c.socket.once('mux-peer-subscription', resolve));
      const subscribed = await subscribeWith(d, mux, 1, second);
      expect(features(subscribed.peerFeatures)).toEqual(both ? knows : base);
      expect(features((await event).peerFeatures)).toEqual(both ? knows : base);
    }
  });

  // The largest padding step gives an envelope of 27,905 bytes on the first message of a session. On the one-chat
  // transport the 32,768-byte limit also holds the device proof, whose resource and Ed25519 text need under 1 KB.
  it('carries the largest padding step on both transports', async () => {
    const shell = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1, olmMessage: '' } };
    const largest = { ...shell, data: { version: 1, olmMessage: 'A'.repeat(27_905 - JSON.stringify(shell).length) } };
    expect(Buffer.byteLength(JSON.stringify(largest))).toBe(27_905);
    const r = await room(); const alice = await peer(); const bob = await peer();
    expect(await legacyJoin(alice, r, 0)).toMatchObject({ status: 'accepted' });
    expect(await legacyJoin(bob, r, 1)).toMatchObject({ status: 'accepted' });
    bob.socket.on('chat-message', (_message: unknown, answer: (value: unknown) => void) => answer({ accepted: true, outcome: 'accepted' }));
    const proof = alice.proof('relay:message', { conversationId: r.roomId });
    const signedProof = { ...proof, deviceAuthorizationProof: { ...proof.deviceAuthorizationProof, signature: 'A'.repeat(88) } };
    expect(await ack(alice.socket, 'chat-message', { envelope: largest, recipientRoutingId: r.routes[1], ...signedProof })).not.toHaveProperty('error');
    const m = await room(); const carol = await peer(); const dave = await peer();
    expect(await subscribeWith(carol, m, 0, base)).toMatchObject({ status: 'subscribed' });
    expect(await subscribeWith(dave, m, 1, base)).toMatchObject({ status: 'subscribed' });
    expect(await ack(carol.socket, 'mux-send-message', { version: 1, roomId: m.roomId, envelope: largest,
      ...carol.proof('relay:message', { conversationId: m.roomId, routingAddress: m.routes[0], peerRoutingAddress: m.routes[1], connectionGeneration: carol.socket.id }) })).not.toHaveProperty('error');
  });
});
