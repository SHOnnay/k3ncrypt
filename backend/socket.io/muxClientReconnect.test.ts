import { createServer, type Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import { Server, type Socket as ServerSocket } from 'socket.io';
import socketIOClient, { type Socket } from 'socket.io-client';
import { MultiplexedRelayConnection } from '../../service/src/transports/multiplexedRelayConnection';
import type { DeviceProofOperation } from '../../service/src/devices/deviceProofClient';

/**
 * K3-601: what happens to every chat when the one shared connection drops and returns. A real Socket.IO client and server,
 * because the losses come from what the library does around a drop: acknowledgements that never arrive, and events that
 * wait in its buffer and go out first on the next connection.
 */
const FEATURES = ['room-message-v1', 'room-call-signal-v2'];
const rooms = ['1', '2', '3'].map((digit) => ({
  roomId: `11111111-1111-4111-8111-${digit.repeat(12)}`, local: `aaaaaaaa-aaaa-4aaa-8aaa-${digit.repeat(12)}`, peer: `bbbbbbbb-bbbb-4bbb-8bbb-${digit.repeat(12)}`,
}));
type Payload = Record<string, any>;
type Answer = (payload: Payload, ack: (response: Payload) => void, socket: ServerSocket) => void;

let http: HttpServer; let relay: Server; let client: Socket; let connection: MultiplexedRelayConnection;
let connects: number; let subscribed: Array<{ generation: string; roomId: string }>;
let onAuthenticate: Answer; let onSubscribe: Answer; let live: ServerSocket[];
let nonce = 0; let signals: string[]; let wakes: string[]; let onWake: Answer;
let acquire: jest.Mock;
let managers: ReturnType<MultiplexedRelayConnection['forRoom']>[];
const carrier = () => { nonce += 1; return { proofNonce: `nonce-${nonce}`, deviceAuthorizationProof: { nonce: `nonce-${nonce}` } }; };

const accept: Answer = (payload, ack, socket) => {
  subscribed.push({ generation: socket.id, roomId: payload.roomId });
  ack({ version: 1, status: 'subscribed', roomId: payload.roomId, connectionGeneration: payload.connectionGeneration,
    subscriptionNonce: payload.proofNonce, expiresAt: Date.now() + 300_000, peerFeatures: FEATURES });
};
const authenticate: Answer = (payload, ack, socket) => {
  // As the real relay: a proof bound to another connection is refused and the connection is closed.
  if (payload.connectionGeneration !== socket.id) { ack({ error: 'Relay authentication rejected.' }); socket.disconnect(true); return; }
  ack({ version: 1, status: 'authenticated', connectionGeneration: socket.id });
};
const wake: Answer = (payload, ack) => { wakes.push(`${payload.kind}:${payload.wakeId}`); ack({ version: 1, status: 'accepted', roomId: payload.roomId, peer: 'absent' }); };
const until = async (condition: () => boolean, timeoutMs: number): Promise<number> => {
  const startedAt = Date.now();
  while (!condition()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error(`Not reached within ${timeoutMs} ms.`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return Date.now() - startedAt;
};
const active = (): number => rooms.filter(({ roomId }) => connection.currentGeneration() !== undefined &&
  subscribed.some((item) => item.roomId === roomId && item.generation === client.id) && connection.peerSupportsFeature(roomId, 'room-message-v1')).length;
/** The network goes away without a goodbye; the client's own reconnection brings it back. */
const drop = (): void => { live[live.length - 1].conn.close(true); };

beforeEach(async () => {
  connects = 0; signals = []; wakes = []; onWake = wake; managers = []; subscribed = []; live = []; onAuthenticate = authenticate; onSubscribe = accept;
  acquire = jest.fn(async (_operation: DeviceProofOperation) => carrier());
  http = createServer(); relay = new Server(http);
  relay.on('connection', (socket) => {
    connects += 1; live.push(socket);
    socket.on('mux-authenticate', (payload, ack) => onAuthenticate(payload, ack, socket));
    socket.on('mux-subscribe', (payload, ack) => onSubscribe(payload, ack, socket));
    socket.on('mux-mailbox-replay', (payload, ack) => ack({ version: 1, status: 'accepted', roomId: payload.roomId }));
    socket.on('mux-send-signal', (payload, ack) => { signals.push(payload.envelope.data.name); ack({ version: 1, status: 'routed', roomId: payload.roomId }); });
    socket.on('mux-call-wake', (payload, ack) => onWake(payload, ack, socket));
    socket.on('mux-unsubscribe', (payload, ack) => ack({ status: 'unsubscribed', roomId: payload.roomId, connectionGeneration: socket.id }));
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  client = socketIOClient(`http://127.0.0.1:${(http.address() as AddressInfo).port}/`, { transports: ['websocket'], forceNew: true, reconnectionDelay: 20, reconnectionDelayMax: 40 });
  connection = new MultiplexedRelayConnection(client);
  for (const room of rooms) {
    const manager = connection.forRoom(room.roomId, room.peer); managers.push(manager);
    manager.setDeviceProofProvider({ acquire }); manager.setProtocolFeatures(FEATURES);
    await manager.join(room.roomId, room.local, 'control', 'routing-proof');
  }
  expect(active()).toBe(3);
});
afterEach(async () => {
  client.disconnect(); await connection.close();
  await new Promise<void>((resolve) => { relay.close(() => resolve()); });
});

jest.setTimeout(10_000);
describe('K3-601 the shared connection drops and returns', () => {
  it('brings every chat back after a plain drop', async () => {
    drop();
    await until(() => connects === 2 && active() === 3, 2_000);
  });

  it('brings every chat back when the first authentication after the drop fails', async () => {
    acquire.mockImplementationOnce(async () => { throw new Error('proof endpoint is still starting'); });
    drop();
    await until(() => connects === 2 && active() === 3, 5_000);
  });

  it('a retry whose timer fires a moment before the noted time still brings the chat back', async () => {
    // Timers and the wall clock are not the same clock: a timer can fire a millisecond early, and the clock can be set back.
    acquire.mockImplementationOnce(async () => { throw new Error('proof endpoint is still starting'); });
    drop();
    const states = [...(connection as unknown as { rooms: Map<string, { nextRenewalAt?: number }> }).rooms.values()];
    await until(() => connects === 2 && states.every((state) => state.nextRenewalAt !== undefined), 2_000);
    for (const state of states) state.nextRenewalAt! += 60_000;
    await until(() => connects === 2 && active() === 3, 6_000);
  });

  it('does not send a proof of the old connection on the new one, which made the relay close it for good', async () => {
    let release: () => void = () => undefined;
    acquire.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(carrier()); }));
    drop();
    await until(() => connects === 2 && acquire.mock.calls.filter(([operation]) => operation === 'relay:connect').length === 2, 2_000);
    drop();
    await until(() => !client.connected, 2_000);
    release();
    await until(() => connects >= 3 && active() === 3, 5_000);
    expect(connects).toBe(3);
  });

  it('does not wait for an answer that was lost with the old connection (authentication)', async () => {
    onAuthenticate = () => { onAuthenticate = authenticate; drop(); };
    drop();
    await until(() => connects === 3 && active() === 3, 3_000);
  });

  it('does not wait for an answer that was lost with the old connection (one chat of several)', async () => {
    onSubscribe = () => { onSubscribe = accept; drop(); };
    drop();
    await until(() => connects === 3 && active() === 3, 3_000);
  });

  it('a chat that was backing off comes back with the connection, not when its old wait ends', async () => {
    const state = (connection as unknown as { rooms: Map<string, { nextRenewalAt?: number; renewalFailures: number }> }).rooms.get(rooms[1].roomId)!;
    state.renewalFailures = 8; state.nextRenewalAt = Date.now() + 5 * 60_000;
    drop();
    await until(() => connects === 2 && active() === 3, 3_000);
  });

  it('a chat the relay was too busy for is tried again, not given up', async () => {
    let refused = 0;
    onSubscribe = (payload, ack, socket) => {
      if (payload.roomId === rooms[1].roomId && refused === 0) { refused += 1; ack({ error: 'Room subscription rejected.', code: 'rate-limited', retryable: true }); return; }
      accept(payload, ack, socket);
    };
    drop();
    await until(() => connects === 2 && active() === 3, 6_000);
    expect(refused).toBe(1);
  });

  it('a chat the relay refuses for good stays closed, and the others still come back', async () => {
    let refused = 0;
    onSubscribe = (payload, ack, socket) => {
      if (payload.roomId === rooms[0].roomId) { refused += 1; ack({ error: 'Room subscription rejected.' }); return; }
      accept(payload, ack, socket);
    };
    drop();
    await until(() => connects === 2 && active() === 2, 3_000);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(refused).toBe(1);
  });

  it('says hello once per connection, also when several callers want the connection at the same time', async () => {
    let hellos = 0;
    // Socket.IO packet type 0 is CONNECT. The relay closes a connection that sends it twice.
    relay.engine.on('connection', (raw: { on(event: 'message', listener: (data: unknown) => void): void }) => raw.on('message', (data) => { if (String(data).startsWith('0')) hellos += 1; }));
    drop();
    await until(() => !client.connected, 2_000);
    const sends = rooms.map(({ roomId }) => connection.requestCallWake(roomId, 'ring', 'wake', 200));
    await until(() => connects === 2 && active() === 3, 3_000);
    await Promise.all(sends);
    expect(hellos).toBe(1);
    expect(connects).toBe(2);
    expect(client.connected).toBe(true);
  });

  it('a call signal made during the drop waits for the chat to be back and is sent once', async () => {
    drop();
    await until(() => !client.connected, 2_000);
    await managers[2].sendEnvelope('signaling', { version: 2, strategy: 'vodozemac-olm-v1', data: { name: 'hang-up' } }, rooms[2].peer);
    expect(connects).toBe(2);
    expect(signals).toEqual(['hang-up']);
  });

  it('a call started during the drop still asks the relay to wake the contact, once', async () => {
    drop();
    await until(() => !client.connected, 2_000);
    // The last chat to come back: its own subscription is what the relay needs to know whom to wake.
    expect(await connection.requestCallWake(rooms[2].roomId, 'ring', 'wake-1')).toBe('absent');
    expect(wakes).toEqual(['ring:wake-1']);
  });

  it('a wake request lost with the connection is asked again with the same id', async () => {
    onWake = () => { onWake = wake; drop(); };
    expect(await connection.requestCallWake(rooms[2].roomId, 'ring', 'wake-1')).toBe('absent');
    expect(wakes).toEqual(['ring:wake-1']);
    expect(connects).toBe(2);
  });

  it('a wake request the relay refuses or never answers is not repeated', async () => {
    onWake = (payload, ack) => { wakes.push(payload.wakeId); ack({ error: 'Multiplexed call wake rejected.' }); };
    expect(await connection.requestCallWake(rooms[2].roomId, 'ring', 'wake-1')).toBe('unknown');
    onWake = (payload) => { wakes.push(payload.wakeId); };
    expect(await connection.requestCallWake(rooms[2].roomId, 'ring', 'wake-2', 100)).toBe('unknown');
    expect(wakes).toEqual(['wake-1', 'wake-2']);
  });

  it('a chat closed while the connection drops can be opened again', async () => {
    live[0].removeAllListeners('mux-unsubscribe');
    const closing = managers[0].close().catch(() => undefined);
    drop();
    await closing;
    await until(() => connects === 2 && client.connected, 2_000);
    const again = connection.forRoom(rooms[0].roomId, rooms[0].peer);
    again.setDeviceProofProvider({ acquire }); again.setProtocolFeatures(FEATURES);
    await again.join(rooms[0].roomId, rooms[0].local, 'control', 'routing-proof');
    await until(() => active() === 3, 2_000);
  });

  it('a first join continues when the connection is replaced under it', async () => {
    const room = { roomId: '11111111-1111-4111-8111-444444444444', local: 'aaaaaaaa-aaaa-4aaa-8aaa-444444444444', peer: 'bbbbbbbb-bbbb-4bbb-8bbb-444444444444' };
    const manager = connection.forRoom(room.roomId, room.peer);
    manager.setDeviceProofProvider({ acquire }); manager.setProtocolFeatures(FEATURES);
    onSubscribe = () => { onSubscribe = accept; drop(); };
    await manager.join(room.roomId, room.local, 'control', 'routing-proof');
    expect(connects).toBe(2);
    expect(manager.peerSupportsFeature('room-message-v1')).toBe(true);
    await until(() => active() === 3, 2_000);
  });

  it('opens a new connection after the relay refused one authentication, but not after a takeover', async () => {
    onAuthenticate = (_payload, ack, socket) => { onAuthenticate = authenticate; ack({ error: 'Relay authentication rejected.' }); socket.disconnect(true); };
    drop();
    await until(() => connects === 3 && active() === 3, 4_000);
    live[live.length - 1].disconnect(true); // Another connection of this same device took over: do not fight it.
    await until(() => !client.connected, 2_000);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(connects).toBe(3);
  }, 12_000);
});
