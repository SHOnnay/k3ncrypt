import type { Socket } from 'socket.io-client';
import { MultiplexedRelayConnection } from './multiplexedRelayConnection';
import type { DeviceProofOperation } from '../devices/deviceProofClient';
import type { DeviceResourceContext } from '../devices/trustProtocol';

class FakeSocket {
  connected = true;
  id = 'socket-generation-a';
  private readonly listeners = new Map<string, Set<(...args: any[]) => void>>();
  readonly events: Array<{ event: string; payload: any }> = [];
  dropNextSubscriptionAck = false;
  readonly disconnect = jest.fn(() => { this.connected = false; });
  on(event: string, listener: (...args: any[]) => void): this { const items = this.listeners.get(event) ?? new Set(); items.add(listener); this.listeners.set(event, items); return this; }
  off(event: string, listener: (...args: any[]) => void): this { this.listeners.get(event)?.delete(listener); return this; }
  emit(event: string, payload: any, ack?: (response: any) => void): this {
    this.events.push({ event, payload });
    if (event === 'mux-authenticate') ack?.({ version: 1, status: 'authenticated', connectionGeneration: payload.connectionGeneration });
    if (event === 'mux-subscribe' && this.dropNextSubscriptionAck) { this.dropNextSubscriptionAck = false; return this; }
    if (event === 'mux-subscribe') ack?.({ version: 1, status: 'subscribed', roomId: payload.roomId, connectionGeneration: payload.connectionGeneration, subscriptionNonce: payload.proofNonce, expiresAt: Date.now() + 300_000, peerFeatures: ['room-message-v1', 'room-call-signal-v2'] });
    if (event === 'mux-mailbox-replay') ack?.({ version: 1, status: 'accepted', roomId: payload.roomId });
    if (event === 'mux-send-message') ack?.({ version: 1, status: 'stored', id: 'message-id', timestamp: 123 });
    if (event === 'mux-send-signal') ack?.({ version: 1, status: 'routed', roomId: payload.roomId });
    if (event === 'mux-unsubscribe') ack?.({ status: 'unsubscribed', roomId: payload.roomId, connectionGeneration: payload.connectionGeneration });
    return this;
  }
  trigger(event: string, ...args: unknown[]): void { for (const listener of this.listeners.get(event) ?? []) listener(...args); }
}

const proofProvider = () => {
  const requests: Array<{ operation: DeviceProofOperation; resource?: DeviceResourceContext }> = [];
  return {
    requests,
    acquire: jest.fn(async (operation: DeviceProofOperation, resource?: DeviceResourceContext) => {
      requests.push({ operation, resource });
      return { proofNonce: `nonce-${requests.length}`, deviceAuthorizationProof: { nonce: `nonce-${requests.length}` } } as never;
    }),
  };
};

const room = (suffix: string): string => `11111111-1111-4111-8111-${suffix.repeat(12)}`;

describe('multiplexed relay connection Stage 1A', () => {
  it('authenticates once and creates two independently bound room subscriptions on one socket', async () => {
    const socket = new FakeSocket();
    const connection = new MultiplexedRelayConnection(socket as unknown as Socket);
    const proofs = proofProvider();
    const roomA = room('1'); const roomB = room('2');
    const managerA = connection.forRoom(roomA, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    const managerB = connection.forRoom(roomB, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    managerA.setDeviceProofProvider(proofs);
    managerB.setDeviceProofProvider(proofs);
    managerA.setProtocolFeatures(['room-message-v1']);
    managerB.setProtocolFeatures(['room-message-v1']);

    await managerA.join(roomA, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'control-a', 'routing-proof-a');
    await managerB.join(roomB, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'control-b', 'routing-proof-b');

    expect(socket.events.filter(({ event }) => event === 'mux-authenticate')).toHaveLength(1);
    expect(socket.events.filter(({ event }) => event === 'mux-subscribe').map(({ payload }) => payload.roomId)).toEqual([roomA, roomB]);
    const subscriptions = socket.events.filter(({ event }) => event === 'mux-subscribe').map(({ payload }) => payload);
    expect(subscriptions[0]).toMatchObject({ connectionGeneration: socket.id, roomId: roomA, routingAddress: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', peerRoutingAddress: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', proofOperation: 'relay:subscribe' });
    expect(subscriptions[1]).toMatchObject({ connectionGeneration: socket.id, roomId: roomB, routingAddress: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', peerRoutingAddress: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', proofOperation: 'relay:subscribe' });
    expect(proofs.requests).toEqual([
      { operation: 'relay:connect', resource: { connectionGeneration: socket.id } },
      { operation: 'relay:subscribe', resource: { conversationId: roomA, routingAddress: subscriptions[0].routingAddress, peerRoutingAddress: subscriptions[0].peerRoutingAddress, connectionGeneration: socket.id } },
      { operation: 'relay:subscribe', resource: { conversationId: roomB, routingAddress: subscriptions[1].routingAddress, peerRoutingAddress: subscriptions[1].peerRoutingAddress, connectionGeneration: socket.id } },
    ]);
    expect(managerA.peerSupportsFeature('room-message-v1')).toBe(true);
    await managerA.close();
    await managerB.close();
    await connection.close();
  });

  it('uses a new authentication proof and resubscribes each room after socket generation changes', async () => {
    const socket = new FakeSocket();
    const connection = new MultiplexedRelayConnection(socket as unknown as Socket);
    const proofs = proofProvider();
    const managerA = connection.forRoom(room('3'), 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    const managerB = connection.forRoom(room('4'), 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    managerA.setDeviceProofProvider(proofs); managerB.setDeviceProofProvider(proofs);
    await managerA.join(room('3'), 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'control-a', 'route-a');
    await managerB.join(room('4'), 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'control-b', 'route-b');

    socket.connected = false; socket.trigger('disconnect');
    expect(managerA.peerSupportsFeature('room-message-v1')).toBe(false);
    socket.id = 'socket-generation-b'; socket.connected = true; socket.trigger('connect');
    await new Promise<void>((resolve) => setImmediate(resolve));

    const authEvents = socket.events.filter(({ event }) => event === 'mux-authenticate');
    const subscribeEvents = socket.events.filter(({ event }) => event === 'mux-subscribe');
    expect(authEvents.map(({ payload }) => payload.connectionGeneration)).toEqual(['socket-generation-a', 'socket-generation-b']);
    expect(subscribeEvents.slice(2).map(({ payload }) => payload.connectionGeneration)).toEqual(['socket-generation-b', 'socket-generation-b']);
    expect(proofs.requests.filter(({ operation }) => operation === 'relay:connect')).toHaveLength(2);
    expect(managerA.peerSupportsFeature('room-message-v1')).toBe(true);
    await connection.close();
  });

  // Relay restarted mid-call (2026-11-16 04:56Z): the phone resubscribed to the new relay first, so the caller never got a
  // peer notice. The caller's own resubscription answer says the contact is there, and must release its wait.
  it('a resubscription that finds the contact already back releases a caller waiting for them', async () => {
    const socket = new FakeSocket();
    const connection = new MultiplexedRelayConnection(socket as unknown as Socket);
    const roomId = room('9');
    const manager = connection.forRoom(roomId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    manager.setDeviceProofProvider(proofProvider()); manager.setProtocolFeatures(['room-message-v1']);
    await manager.join(roomId, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'control', 'route-proof');
    const waiter = manager.waitForPeerJoin(60_000);
    let released = false; void waiter.promise.then((joined) => { released = joined; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(released).toBe(false); // The contact was already present before the wait: nothing new yet.
    socket.connected = false; socket.trigger('disconnect');
    socket.id = 'socket-generation-b'; socket.connected = true; socket.trigger('connect');
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(released).toBe(true);
    await connection.close();
  });

  it('K3-308: advertises session-repair-auth-v1 on subscribe and keeps a peer subscription that holds it', async () => {
    const socket = new FakeSocket();
    const connection = new MultiplexedRelayConnection(socket as unknown as Socket);
    const roomId = room('8');
    const peer = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const manager = connection.forRoom(roomId, peer);
    manager.setDeviceProofProvider(proofProvider());
    manager.setProtocolFeatures(['room-message-v1', 'session-repair-auth-v1']);
    await manager.join(roomId, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'control', 'route-proof');
    const subscription = socket.events.find(({ event }) => event === 'mux-subscribe')!.payload;
    expect(subscription.protocolFeatures).toEqual(['room-message-v1', 'session-repair-auth-v1']);
    socket.trigger('mux-peer-subscription', { version: 1, roomId, connectionGeneration: socket.id, subscriptionNonce: subscription.proofNonce,
      peerRoutingAddress: peer, peerFeatures: ['room-message-v1', 'room-call-signal-v2', 'session-repair-auth-v1'] });
    expect(manager.peerSupportsFeature('session-repair-auth-v1')).toBe(true);
    expect(manager.peerSupportsFeature('room-message-v1')).toBe(true);
    await connection.close();
  });

  it('updates an existing room when the peer subscribes after initial negotiation', async () => {
    const socket = new FakeSocket();
    const connection = new MultiplexedRelayConnection(socket as unknown as Socket);
    const proofs = proofProvider();
    const roomId = room('7');
    const peer = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const manager = connection.forRoom(roomId, peer);
    manager.setDeviceProofProvider(proofs);
    manager.setProtocolFeatures(['room-message-v1']);
    await manager.join(roomId, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'control', 'route-proof');
    expect(manager.peerSupportsFeature('room-message-v1')).toBe(true);
    const subscription = socket.events.find(({ event }) => event === 'mux-subscribe')!.payload;
    const peerJoined = { version: 1, roomId, connectionGeneration: socket.id, subscriptionNonce: subscription.proofNonce,
      peerRoutingAddress: peer, peerFeatures: [] };
    socket.trigger('mux-peer-subscription', { ...peerJoined, subscriptionNonce: 'stale-nonce' });
    expect(manager.peerSupportsFeature('room-message-v1')).toBe(true);
    socket.trigger('mux-peer-subscription', peerJoined);
    expect(manager.peerSupportsFeature('room-message-v1')).toBe(false);
    socket.trigger('mux-peer-subscription', { ...peerJoined, peerFeatures: ['room-message-v1'] });
    expect(manager.peerSupportsFeature('room-message-v1')).toBe(true);
    await connection.close();
  });

  it('K3-308: passes the signed repair request (if any) to the room handler; other extra keys still drop the frame', async () => {
    const socket = new FakeSocket(), connection = new MultiplexedRelayConnection(socket as unknown as Socket), proofs = proofProvider();
    const roomId = room('9'), peer = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const manager = connection.forRoom(roomId, peer); manager.setDeviceProofProvider(proofs); manager.setProtocolFeatures(['room-message-v1']);
    await manager.join(roomId, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'control', 'routing-proof');
    const sub = socket.events.find(({ event }) => event === 'mux-subscribe')!.payload;
    const received: unknown[] = [];
    manager.onSessionRepairRequested((request) => { received.push(request); });
    const frame = { version: 1, roomId, connectionGeneration: socket.id, subscriptionNonce: sub.proofNonce };
    const signed = { canonicalUnsignedJson: '{}', signature: 'c2ln' };
    socket.trigger('mux-session-repair-requested', frame);
    socket.trigger('mux-session-repair-requested', { ...frame, authenticatedRequest: signed });
    socket.trigger('mux-session-repair-requested', { ...frame, extra: 'x' });
    socket.trigger('mux-session-repair-requested', { ...frame, subscriptionNonce: 'stale', authenticatedRequest: signed });
    expect(received).toEqual([undefined, signed]);
    await connection.close();
  });

  it('K3-308: a request for a fresh session carries the signed request only when one is given', async () => {
    const socket = new FakeSocket(), connection = new MultiplexedRelayConnection(socket as unknown as Socket), proofs = proofProvider();
    const roomId = room('a'), peer = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const manager = connection.forRoom(roomId, peer); manager.setDeviceProofProvider(proofs); manager.setProtocolFeatures(['room-message-v1']);
    await manager.join(roomId, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'control', 'routing-proof');
    const signed = { canonicalUnsignedJson: '{}', signature: 'c2ln' };
    await manager.requestSessionRepair(50);
    await manager.requestSessionRepair(50, signed);
    const sent = socket.events.filter(({ event }) => event === 'mux-session-repair-request').map(({ payload }) => payload);
    expect(sent).toHaveLength(2);
    expect('authenticatedRequest' in sent[0]).toBe(false);
    expect(sent[1].authenticatedRequest).toEqual(signed);
    await connection.close();
  });

  it('K3-304: a yes, a clear no, and an answer that never came to a request for a fresh session are told apart', async () => {
    const socket = new FakeSocket(), connection = new MultiplexedRelayConnection(socket as unknown as Socket), proofs = proofProvider();
    const roomId = room('b'), manager = connection.forRoom(roomId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    manager.setDeviceProofProvider(proofs); manager.setProtocolFeatures(['room-message-v1']);
    await manager.join(roomId, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'control', 'routing-proof');
    let answer: ((ack: (response: unknown) => void) => void) | undefined;
    const emit = socket.emit.bind(socket);
    socket.emit = (event, payload, ack) => { emit(event, payload, ack); if (event === 'mux-session-repair-request') answer?.(ack!); return socket; };
    const sent = () => socket.events.filter(({ event }) => event === 'mux-session-repair-request').length;

    answer = (ack) => ack({ version: 1, status: 'ok', roomId, forwarded: true });
    expect(await manager.requestSessionRepair(50)).toBe(true);
    answer = (ack) => ack({ version: 1, status: 'ok', roomId, forwarded: false });
    expect(await manager.requestSessionRepair(50)).toBe(false);
    answer = (ack) => ack({ version: 1, error: 'mux-rate-limited' });
    expect(await manager.requestSessionRepair(50)).toBe(false);
    answer = undefined;
    expect(await manager.requestSessionRepair(20)).toBeUndefined();
    answer = () => { socket.connected = false; socket.trigger('disconnect', 'transport close'); };
    expect(await manager.requestSessionRepair(20)).toBeUndefined();
    expect(sent()).toBe(5);
    await connection.close();
  });

  it('K3-304: a request that did not go out, because the connection changed while its proof was made, is a clear no', async () => {
    const socket = new FakeSocket(), connection = new MultiplexedRelayConnection(socket as unknown as Socket), proofs = proofProvider();
    const roomId = room('c'), manager = connection.forRoom(roomId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    manager.setDeviceProofProvider(proofs); manager.setProtocolFeatures(['room-message-v1']);
    await manager.join(roomId, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'control', 'routing-proof');
    proofs.acquire.mockImplementationOnce(async () => { socket.id = 'socket-generation-b'; return { proofNonce: 'late', deviceAuthorizationProof: { nonce: 'late' } } as never; });
    expect(await manager.requestSessionRepair(20)).toBe(false);
    expect(socket.events.some(({ event }) => event === 'mux-session-repair-request')).toBe(false);
    await connection.close();
  });

  it('uses only an explicitly supplied authenticated message floor for offline sends, never for calls or another room', async () => {
    const socket = new FakeSocket(), connection = new MultiplexedRelayConnection(socket as unknown as Socket), proofs = proofProvider();
    const roomId = room('8'), peer = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', local = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const manager = connection.forRoom(roomId, peer); manager.setDeviceProofProvider(proofs); manager.setProtocolFeatures(['room-message-v1']);
    await manager.join(roomId, local, 'control', 'routing-proof');
    const sub = socket.events.find(({ event }) => event === 'mux-subscribe')!.payload;
    socket.trigger('mux-peer-subscription', { version: 1, roomId, connectionGeneration: socket.id, subscriptionNonce: sub.proofNonce, peerRoutingAddress: peer, peerFeatures: [] });
    const envelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { opaque: true } };
    await expect(manager.sendEnvelope('message', envelope, peer)).rejects.toThrow('not negotiated');
    manager.setAuthenticatedMessageVersionFloor(1);
    await expect(manager.sendEnvelope('message', envelope, peer)).resolves.toEqual({ id: 'message-id', timestamp: 123 });
    expect(manager.peerSupportsFeature('room-message-v1')).toBe(false); // No fabricated live advertisement.
    await expect(manager.sendEnvelope('signaling', envelope, peer)).rejects.toThrow('not negotiated');
    await expect(manager.sendEnvelope('message', envelope, local)).rejects.toThrow('immutable peer route');
    expect(() => manager.setAuthenticatedMessageVersionFloor(2 as 1)).toThrow();
    manager.setAuthenticatedMessageVersionFloor(0);
    await expect(manager.sendEnvelope('message', envelope, peer)).rejects.toThrow('not negotiated');
    await connection.close();
  });

  it('sends only explicit room-bound V1 envelopes and routes acceptance to that room handler', async () => {
    const socket = new FakeSocket();
    const connection = new MultiplexedRelayConnection(socket as unknown as Socket);
    const proofs = proofProvider();
    const roomId = room('5');
    const peer = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const local = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const manager = connection.forRoom(roomId, peer);
    manager.setDeviceProofProvider(proofs);
    manager.setProtocolFeatures(['join-introduction-v1', 'room-message-v1']);
    await manager.join(roomId, local, 'control', 'routing-proof');

    const envelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { opaque: true } };
    await expect(manager.sendEnvelope('message', envelope, peer)).resolves.toEqual({ id: 'message-id', timestamp: 123 });
    const send = socket.events.find(({ event }) => event === 'mux-send-message')!;
    expect(send.payload).toMatchObject({ version: 1, roomId, envelope, proofOperation: 'relay:message' });
    expect(proofs.requests[proofs.requests.length - 1]).toEqual({ operation: 'relay:message', resource: { conversationId: roomId, routingAddress: local, peerRoutingAddress: peer, connectionGeneration: socket.id } });
    await expect(manager.sendEnvelope('message', envelope, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc')).rejects.toThrow('immutable peer route');
    await expect(manager.sendEnvelope('signaling', envelope, peer)).resolves.toEqual({});
    const signal = socket.events.find(({ event }) => event === 'mux-send-signal')!;
    expect(signal.payload).toMatchObject({ version: 1, roomId, envelope, proofOperation: 'relay:signal' });
    expect(proofs.requests[proofs.requests.length - 1]).toEqual({ operation: 'relay:signal', resource: { conversationId: roomId, routingAddress: local, peerRoutingAddress: peer, connectionGeneration: socket.id } });

    const receive = jest.fn(async () => ({ outcome: 'accepted' as const }));
    manager.setEnvelopeHandler(receive);
    const sub = socket.events.find(({ event }) => event === 'mux-subscribe')!.payload;
    socket.trigger('mux-call-signal', { version: 1, roomId, senderRoutingAddress: peer, recipientRoutingAddress: local,
      connectionGeneration: socket.id, subscriptionNonce: sub.proofNonce, envelope });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(receive).toHaveBeenCalledWith({ conversationId: roomId, channel: 'signaling', envelope, senderRoutingId: peer });
    receive.mockClear();
    const frame = { version: 1, roomId, id: 'incoming-id', timestamp: 456, senderRoutingAddress: peer, recipientRoutingAddress: local,
      envelope, claimId: 'claim-id', connectionGeneration: socket.id, subscriptionNonce: sub.proofNonce };
    const acceptedAck = jest.fn();
    socket.trigger('mux-envelope', { ...frame, roomId: room('6') }, acceptedAck);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(receive).not.toHaveBeenCalled();
    expect(acceptedAck).not.toHaveBeenCalled();

    const wrongRouteAck = jest.fn();
    socket.trigger('mux-envelope', { ...frame, senderRoutingAddress: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }, wrongRouteAck);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(receive).not.toHaveBeenCalled();
    expect(wrongRouteAck).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'retryable', roomId, id: frame.id }));

    const goodAck = jest.fn();
    socket.trigger('mux-envelope', frame, goodAck);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(receive).toHaveBeenCalledWith(expect.objectContaining({ conversationId: roomId, senderRoutingId: peer, messageId: frame.id }));
    expect(goodAck).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'accepted', roomId, id: frame.id, claimId: frame.claimId,
      connectionGeneration: socket.id, subscriptionNonce: sub.proofNonce }));
    await connection.close();
  });

  it('retries a transient per-room renewal failure with backoff and resumes the lease', async () => {
    jest.useFakeTimers();
    try {
      const socket = new FakeSocket();
      const connection = new MultiplexedRelayConnection(socket as unknown as Socket);
      const proofs = proofProvider();
      const roomId = room('8');
      const manager = connection.forRoom(roomId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
      manager.setDeviceProofProvider(proofs);
      await manager.join(roomId, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'control', 'route-proof');
      proofs.acquire.mockRejectedValueOnce(new Error('temporary proof endpoint failure'))
        .mockRejectedValueOnce(new Error('second temporary proof endpoint failure'));

      await jest.advanceTimersByTimeAsync(240_000);
      expect(socket.events.filter(({ event }) => event === 'mux-subscribe')).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(3_000);
      expect(socket.events.filter(({ event }) => event === 'mux-subscribe')).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(6_000);
      expect(socket.events.filter(({ event }) => event === 'mux-subscribe')).toHaveLength(2);
      expect(socket.events.filter(({ event }) => event === 'mux-mailbox-replay')).toHaveLength(2);
      await connection.close();
    } finally { jest.useRealTimers(); }
  });

  it('honors Retry-After after a rate-limited subscription proof request', async () => {
    jest.useFakeTimers();
    try {
      const socket = new FakeSocket();
      const connection = new MultiplexedRelayConnection(socket as unknown as Socket);
      const proofs = proofProvider();
      const roomId = room('9');
      const manager = connection.forRoom(roomId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
      manager.setDeviceProofProvider(proofs);
      await manager.join(roomId, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'control', 'route-proof');
      const rateLimited = Object.assign(new Error('rate limited'), { status: 429, retryAfterMs: 8_000 });
      proofs.acquire.mockRejectedValueOnce(rateLimited);

      await jest.advanceTimersByTimeAsync(240_000);
      expect(socket.events.filter(({ event }) => event === 'mux-subscribe')).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(7_999);
      expect(socket.events.filter(({ event }) => event === 'mux-subscribe')).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(socket.events.filter(({ event }) => event === 'mux-subscribe')).toHaveLength(2);
      await connection.close();
    } finally { jest.useRealTimers(); }
  });

  it('recovers when a renewal ACK is lost while the socket stays connected', async () => {
    jest.useFakeTimers();
    try {
      const socket = new FakeSocket();
      const connection = new MultiplexedRelayConnection(socket as unknown as Socket);
      const manager = connection.forRoom(room('d'), 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
      manager.setDeviceProofProvider(proofProvider());
      await manager.join(room('d'), 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'control', 'route-proof');
      socket.dropNextSubscriptionAck = true;

      await jest.advanceTimersByTimeAsync(240_000);
      await jest.advanceTimersByTimeAsync(15_000);
      expect(socket.events.filter(({ event }) => event === 'mux-subscribe')).toHaveLength(2);
      await jest.advanceTimersByTimeAsync(3_000);
      expect(socket.events.filter(({ event }) => event === 'mux-subscribe')).toHaveLength(3);
      expect(socket.events.filter(({ event }) => event === 'mux-mailbox-replay')).toHaveLength(2);
      await connection.close();
    } finally { jest.useRealTimers(); }
  });

  it('stops renewal and clears the active lease after device authority is revoked', async () => {
    jest.useFakeTimers();
    try {
      const socket = new FakeSocket();
      const connection = new MultiplexedRelayConnection(socket as unknown as Socket);
      const proofs = proofProvider();
      const roomId = room('a');
      const manager = connection.forRoom(roomId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
      manager.setDeviceProofProvider(proofs);
      await manager.join(roomId, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'control', 'route-proof');
      proofs.acquire.mockRejectedValueOnce(Object.assign(new Error('revoked'), { status: 403 }));

      await jest.advanceTimersByTimeAsync(240_000);
      await jest.advanceTimersByTimeAsync(600_000);
      expect(socket.events.filter(({ event }) => event === 'mux-subscribe')).toHaveLength(1);
      await connection.close();
    } finally { jest.useRealTimers(); }
  });

  it('clears a room renewal timer when that room is explicitly unsubscribed', async () => {
    jest.useFakeTimers();
    try {
      const socket = new FakeSocket();
      const connection = new MultiplexedRelayConnection(socket as unknown as Socket);
      const proofs = proofProvider();
      const roomId = room('b');
      const manager = connection.forRoom(roomId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
      manager.setDeviceProofProvider(proofs);
      await manager.join(roomId, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'control', 'route-proof');
      await manager.close();
      await jest.advanceTimersByTimeAsync(600_000);
      expect(socket.events.filter(({ event }) => event === 'mux-subscribe')).toHaveLength(1);
      await connection.close();
    } finally { jest.useRealTimers(); }
  });

  it('resubscribes an expired room when a hidden tab becomes visible', async () => {
    const priorDocument = globalThis.document;
    const listeners = new Map<string, Set<() => void>>();
    const documentStub = {
      visibilityState: 'visible',
      addEventListener: (event: string, listener: () => void) => { const set = listeners.get(event) ?? new Set(); set.add(listener); listeners.set(event, set); },
      removeEventListener: (event: string, listener: () => void) => { listeners.get(event)?.delete(listener); },
    };
    Object.defineProperty(globalThis, 'document', { configurable: true, value: documentStub });
    try {
      const socket = new FakeSocket();
      const connection = new MultiplexedRelayConnection(socket as unknown as Socket);
      const manager = connection.forRoom(room('c'), 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
      manager.setDeviceProofProvider(proofProvider());
      await manager.join(room('c'), 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'control', 'route-proof');
      const state = (connection as unknown as { rooms: Map<string, { expiresAt?: number }> }).rooms.get(room('c'))!;
      state.expiresAt = Date.now() - 1;
      listeners.get('visibilitychange')?.forEach((listener) => listener());
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(socket.events.filter(({ event }) => event === 'mux-subscribe')).toHaveLength(2);
      expect(socket.events.filter(({ event }) => event === 'mux-mailbox-replay')).toHaveLength(2);
      await connection.close();
    } finally {
      Object.defineProperty(globalThis, 'document', { configurable: true, value: priorDocument });
    }
  });
});
