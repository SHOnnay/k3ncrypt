import { ProductionCallNegotiator } from './negotiation';
import { CallMediaController } from './media';
import type { CallSession, CallSignal } from './contracts';
import type { CallMediaConnection } from './webrtc';

const session = (): CallSession => ({ callId: 'call-1', conversationId: 'room', participants: [{ participantId: 'alice', identityId: 'alice-id', verification: 'verified' }, { participantId: 'bob', identityId: 'bob-id', verification: 'verified' }], mediaMode: 'audio', protocolVersion: 2, identityBinding: 'bound', state: 'accepted', createdAt: Date.now(), updatedAt: Date.now(), expiresAt: Date.now() + 60_000 });
const signal = (kind: CallSignal['kind'], payload: unknown): CallSignal => ({ callId: 'call-1', conversationId: 'room', sender: { participantId: 'bob', identityId: 'bob-id', verification: 'verified' }, receiverIdentityId: 'alice-id', mediaMode: 'audio', nonce: '11111111-1111-4111-8111-111111111111', event: kind === 'offer' ? 'connect' : 'connected', kind, payload, sequence: 2, timestamp: Date.now(), expiresAt: Date.now() + 60_000, identityBinding: 'bound', payloadDigest: 'digest' });
const track = { stop: jest.fn() } as unknown as MediaStreamTrack;
const stream = { getTracks: () => [track] } as unknown as MediaStream;

describe('production WebRTC negotiation boundary', () => {
  const setup = () => {
    let current = session(); let receiver: ((value: CallSession, value2: CallSignal) => Promise<void>) | undefined;
    const service = { get: jest.fn(async () => current), event: jest.fn(async (_id: string, event: string) => { current = { ...current, state: event === 'connect' ? 'connecting' : event === 'connected' ? 'connected' : event === 'reconnect' ? 'reconnecting' : event === 'fail' ? 'failed' : event === 'end' ? 'ended' : current.state, updatedAt: Date.now() }; return current; }) };
    const calls: any = { service, end: jest.fn(async (id: string) => service.event(id, 'end')), terminateLocally: jest.fn(async (id: string) => service.event(id, 'fail')), onMediaSignal: jest.fn((listener) => { receiver = listener; return () => undefined; }), sendMediaSignal: jest.fn(async () => undefined) };
    const connection: CallMediaConnection & { addStream: jest.Mock; state: (value: any) => void } = { createOffer: jest.fn(async () => ({ type: 'offer', sdp: 'v=0' })), acceptOffer: jest.fn(async () => ({ type: 'answer', sdp: 'v=0' })), acceptAnswer: jest.fn(async () => undefined), addIceCandidate: jest.fn(async () => undefined), close: jest.fn(async () => undefined), onIceCandidate: jest.fn(() => () => undefined), onStateChange: jest.fn((listener) => { connection.state = listener; return () => undefined; }), addStream: jest.fn(), state: () => undefined };
    const getUserMedia = jest.fn(async () => stream);
    const media = new CallMediaController({ getUserMedia });
    const transport = { connect: jest.fn(async () => connection) };
    const negotiator = new ProductionCallNegotiator(calls, transport, async () => ({ iceServers: [], iceTransportPolicy: 'relay' }), media);
    return { current: () => current, setCurrent: (value: CallSession) => { current = value; }, receiver: () => receiver!, service, calls, connection, transport, negotiator, media, getUserMedia };
  };

  // Calls milestone 2: a slow permission prompt kept preparation running when the offer was requested, and a
  // call that had already moved to connecting failed with "Call media is not prepared."
  it('waits for in-flight media preparation before starting the offer', async () => {
    const test = setup(); let release!: () => void;
    test.getUserMedia.mockImplementationOnce(() => new Promise<MediaStream>((resolve) => { release = () => resolve(stream); }));
    const preparing = test.negotiator.prepareOutgoing(test.current());
    await new Promise((resolve) => setTimeout(resolve, 0));
    test.setCurrent({ ...test.current(), state: 'connecting' });
    const offer = test.negotiator.beginOffer('call-1');
    release(); await preparing;
    await expect(offer).resolves.toBeUndefined();
    expect(test.calls.sendMediaSignal).toHaveBeenCalledWith('call-1', 'connect', 'offer', expect.objectContaining({ type: 'offer' }));
  });

  it('rejects malformed SDP before it reaches the peer connection', async () => {
    const test = setup(); test.setCurrent({ ...test.current(), state: 'ringing' }); await test.negotiator.acceptIncoming(test.current());
    await expect(test.receiver()(test.current(), signal('offer', { type: 'offer', sdp: '' }))).rejects.toThrow('offer rejected');
    expect(test.connection.acceptOffer).not.toHaveBeenCalled();
  });

  it('buffers ICE candidates until the remote offer is applied', async () => {
    const test = setup(); test.setCurrent({ ...test.current(), state: 'ringing' }); await test.negotiator.acceptIncoming(test.current());
    const ice = { candidate: 'candidate:1 1 udp 2122260223 192.0.2.1 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 };
    await test.receiver()(test.current(), signal('ice-candidate', ice));
    expect(test.connection.addIceCandidate).not.toHaveBeenCalled();
    await test.receiver()(test.current(), signal('offer', { type: 'offer', sdp: 'v=0' }));
    expect(test.connection.acceptOffer).toHaveBeenCalled();
    expect(test.connection.addIceCandidate).toHaveBeenCalledWith(ice);
  });

  it('does not flush pre-peer ICE candidates until the remote description is applied', async () => {
    const test = setup(); test.setCurrent({ ...test.current(), state: 'ringing' });
    const ice = { candidate: 'candidate:1 1 udp 2122260223 192.0.2.1 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 };
    await test.receiver()(test.current(), signal('ice-candidate', ice));
    await test.negotiator.acceptIncoming(test.current());
    expect(test.connection.addIceCandidate).not.toHaveBeenCalled();
    await test.receiver()(test.current(), signal('offer', { type: 'offer', sdp: 'v=0' }));
    expect(test.connection.addIceCandidate).toHaveBeenCalledWith(ice);
  });

  it('buffers ICE candidates until the remote answer is applied', async () => {
    const test = setup(); await test.negotiator.prepareOutgoing(test.current());
    const ice = { candidate: 'candidate:2 1 udp 2122260223 192.0.2.2 5001 typ host', sdpMid: '0', sdpMLineIndex: 0 };
    await test.receiver()(test.current(), signal('ice-candidate', ice));
    expect(test.connection.addIceCandidate).not.toHaveBeenCalled();
    await test.receiver()(test.current(), signal('answer', { type: 'answer', sdp: 'v=0' }));
    expect(test.connection.acceptAnswer).toHaveBeenCalled();
    expect(test.connection.addIceCandidate).toHaveBeenCalledWith(ice);
  });

  it('does not report connected when an SDP answer is applied without PeerConnection connectivity', async () => {
    const test = setup(); await test.negotiator.prepareOutgoing(test.current());
    await test.receiver()(test.current(), signal('answer', { type: 'answer', sdp: 'v=0' }));
    expect(test.connection.acceptAnswer).toHaveBeenCalled();
    expect(test.service.event).not.toHaveBeenCalledWith('call-1', 'connected');
    expect(test.current().state).toBe('accepted');
  });

  it('ignores callbacks from a terminated PeerConnection after cleanup', async () => {
    const test = setup(); await test.negotiator.prepareOutgoing(test.current());
    await test.negotiator.end('call-1');
    test.connection.state('failed');
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(test.service.event).toHaveBeenCalledTimes(1);
    expect(test.service.event).toHaveBeenCalledWith('call-1', 'end');
  });

  it('keeps an incoming invitation capture-free until explicit acceptance', async () => {
    const test = setup();
    test.setCurrent({ ...test.current(), state: 'ringing', mediaMode: 'video' });
    expect(test.media.activeStream).toBeUndefined();
    expect(test.getUserMedia).not.toHaveBeenCalled();

    await test.negotiator.acceptIncoming(test.current());

    expect(test.getUserMedia).toHaveBeenCalledWith({ audio: true, video: true });
    expect(test.connection.addStream).toHaveBeenCalledWith(stream);
  });

  it('K3-203: the caller prepares media and the connection while inviting, and sends the offer only after accept', async () => {
    const test = setup();
    test.setCurrent({ ...test.current(), state: 'inviting' });
    await test.negotiator.prepareOutgoing(test.current());
    expect(test.getUserMedia).toHaveBeenCalledTimes(1);
    expect(test.transport.connect).toHaveBeenCalledTimes(1);
    expect(test.calls.sendMediaSignal).not.toHaveBeenCalled();

    test.setCurrent({ ...test.current(), state: 'accepted' });
    await test.negotiator.prepareOutgoing(test.current());
    await test.negotiator.beginOffer('call-1');
    expect(test.transport.connect).toHaveBeenCalledTimes(1);
    expect(test.getUserMedia).toHaveBeenCalledTimes(1);
    expect(test.calls.sendMediaSignal).toHaveBeenCalledWith('call-1', 'connect', 'offer', expect.objectContaining({ type: 'offer' }));
  });

  it('does not prepare outgoing media while the invitation is still ringing', async () => {
    const test = setup();
    test.setCurrent({ ...test.current(), state: 'ringing' });

    await expect(test.negotiator.prepareOutgoing(test.current())).rejects.toThrow('required call state');

    expect(test.getUserMedia).not.toHaveBeenCalled();
    expect(test.transport.connect).not.toHaveBeenCalled();
  });

  it('offers only after explicit media preparation and sends authenticated SDP', async () => {
    const test = setup(); await test.negotiator.prepareOutgoing(test.current()); await test.negotiator.beginOffer('call-1');
    expect(test.getUserMedia).toHaveBeenCalledWith({ audio: true, video: false });
    expect(test.connection.addStream).toHaveBeenCalledWith(stream);
    expect(test.calls.sendMediaSignal).toHaveBeenCalledWith('call-1', 'connect', 'offer', { type: 'offer', sdp: 'v=0' });
  });

  it('preserves outgoing video intent without upgrading an audio invitation', async () => {
    const test = setup();
    test.setCurrent({ ...test.current(), mediaMode: 'video', state: 'accepted' });
    await test.negotiator.prepareOutgoing(test.current());
    expect(test.getUserMedia).toHaveBeenCalledWith({ audio: true, video: true });
  });

  it('fails closed and releases capture on an ICE failure', async () => {
    const test = setup(); await test.negotiator.prepareOutgoing(test.current()); test.connection.state('failed'); await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(test.service.event).toHaveBeenCalledWith('call-1', 'fail');
    expect(track.stop as jest.Mock).toHaveBeenCalled();
  });

  it('ends a failed call through the composition, so this side is not left busy for the next call', async () => {
    const test = setup(); await test.negotiator.prepareOutgoing(test.current()); test.connection.state('failed'); await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(test.calls.terminateLocally).toHaveBeenCalledWith('call-1');
  });

  it('closes the peer and stops capture even when the local end transition fails', async () => {
    const test = setup();
    await test.negotiator.prepareOutgoing(test.current());
    await test.negotiator.beginOffer('call-1');
    test.connection.state('connected');
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    test.service.event.mockRejectedValueOnce(new Error('local transition failed'));

    await expect(test.negotiator.end('call-1')).rejects.toThrow('local transition failed');
    expect(test.calls.end).toHaveBeenCalledWith('call-1');
    expect(test.connection.close).toHaveBeenCalledTimes(1);
    expect(track.stop as jest.Mock).toHaveBeenCalled();
    expect(test.negotiator.getStreams('call-1')).toEqual({ local: undefined, remote: undefined });
  });

  it('locally terminates media idempotently without sending a terminal signal', async () => {
    jest.clearAllMocks();
    const test = setup();
    await test.negotiator.prepareOutgoing(test.current());
    await test.negotiator.terminateLocally('call-1');
    await test.negotiator.terminateLocally('call-1');
    expect(test.connection.close).toHaveBeenCalledTimes(1);
    expect(track.stop as jest.Mock).toHaveBeenCalledTimes(1);
    expect(test.calls.end).not.toHaveBeenCalled();
    expect(test.negotiator.getStreams('call-1')).toEqual({ local: undefined, remote: undefined });
  });

  it('cleans up without a peer connection and coalesces concurrent End actions', async () => {
    jest.clearAllMocks();
    const test = setup();
    test.calls.end.mockImplementation(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    await Promise.all([test.negotiator.end('call-1'), test.negotiator.end('call-1')]);
    expect(test.calls.end).toHaveBeenCalledTimes(1);
    expect(test.connection.close).not.toHaveBeenCalled();
    expect(track.stop as jest.Mock).not.toHaveBeenCalled();
  });

  it('releases the previous peer and stream before preparing the next call', async () => {
    jest.clearAllMocks();
    const test = setup();
    await test.negotiator.prepareOutgoing(test.current());
    await test.negotiator.end('call-1');
    const nextCall = { ...test.current(), callId: 'call-2', state: 'accepted' as const };
    test.setCurrent(nextCall);

    await test.negotiator.prepareOutgoing(nextCall);

    expect(test.transport.connect).toHaveBeenCalledTimes(2);
    expect(test.connection.close).toHaveBeenCalledTimes(1);
    expect(track.stop as jest.Mock).toHaveBeenCalled();
    expect(test.negotiator.getStreams('call-1')).toEqual({ local: undefined, remote: undefined });
    expect(test.negotiator.getStreams('call-2').local).toBe(stream);
  });

  it('does not begin media when permission is denied', async () => {
    const base = setup(); base.setCurrent({ ...base.current(), state: 'ringing' }); const denied = new ProductionCallNegotiator(base.calls, { connect: jest.fn(async () => base.connection) }, async () => ({ iceServers: [] }), new CallMediaController({ getUserMedia: async () => { throw Object.assign(new Error('denied'), { name: 'NotAllowedError' }); } }));
    await expect(denied.acceptIncoming(base.current())).rejects.toThrow('permission was denied');
    expect(base.connection.close).toHaveBeenCalled();
  });

  // K3-108: with "Always relay calls" on, TURN refuses the phone's private host candidate and the browser reports
  // `failed` within milliseconds, before the phone's relay candidate arrives. The same connection then recovers.
  describe('K3-108: ICE failure before the call ever connected', () => {
    const relayCandidate = { candidate: 'candidate:3 1 udp 41885695 203.0.113.9 50000 typ relay raddr 0.0.0.0 rport 0', sdpMid: '0', sdpMLineIndex: 0 };
    beforeEach(() => { jest.useFakeTimers(); });
    afterEach(() => { jest.useRealTimers(); });
    const negotiating = async () => {
      const test = setup(); const states: unknown[] = [];
      test.negotiator.onMediaUpdate((update) => { if (update.state) states.push(update.state); });
      await test.negotiator.prepareOutgoing(test.current());
      await test.negotiator.beginOffer('call-1');
      await test.receiver()(test.current(), signal('answer', { type: 'answer', sdp: 'v=0' }));
      return { ...test, states };
    };
    const settle = () => jest.advanceTimersByTimeAsync(0);

    it('keeps the call when a relay candidate arrives after the first failure, on the same relay-only connection', async () => {
      const test = await negotiating();
      test.connection.state('failed'); await settle();
      expect(test.calls.terminateLocally).not.toHaveBeenCalled();
      expect(test.states).not.toContain('failed');

      await jest.advanceTimersByTimeAsync(3_000);
      await test.receiver()(test.current(), signal('ice-candidate', relayCandidate));
      expect(test.connection.addIceCandidate).toHaveBeenCalledWith(relayCandidate);
      test.connection.state('connecting'); test.connection.state('connected');
      await jest.advanceTimersByTimeAsync(60_000);

      expect(test.current().state).toBe('connected');
      expect(test.calls.terminateLocally).not.toHaveBeenCalled();
      expect(test.connection.close).not.toHaveBeenCalled();
      expect(test.transport.connect).toHaveBeenCalledTimes(1);
      expect(test.transport.connect).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ iceTransportPolicy: 'relay' }));
      expect(test.connection.createOffer).toHaveBeenCalledTimes(1);
    });

    it('fails for real once the window has passed, and repeated failures do not extend it', async () => {
      const test = await negotiating();
      test.connection.state('failed');
      await jest.advanceTimersByTimeAsync(6_000);
      test.connection.state('connecting'); test.connection.state('failed');
      await jest.advanceTimersByTimeAsync(3_999);
      expect(test.calls.terminateLocally).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(test.calls.terminateLocally).toHaveBeenCalledTimes(1);
      expect(test.states.filter((state) => state === 'failed')).toHaveLength(1);
      expect(test.connection.close).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('lets a check that is running at the end of the window finish, then fails at once if it fails', async () => {
      const test = await negotiating();
      test.connection.state('failed');
      await jest.advanceTimersByTimeAsync(9_900);
      test.connection.state('connecting');
      await jest.advanceTimersByTimeAsync(500);
      expect(test.calls.terminateLocally).not.toHaveBeenCalled();
      test.connection.state('failed'); await settle();
      expect(test.calls.terminateLocally).toHaveBeenCalledTimes(1);
    });

    it('ends a call that was connected and then failed at once, as before', async () => {
      const test = await negotiating();
      test.connection.state('failed'); await settle();
      test.connection.state('connected'); await settle();
      test.connection.state('failed'); await settle();
      expect(test.states.at(-1)).toBe('failed');
      expect(test.calls.terminateLocally).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it.each([
      ['hang-up', (test: Awaited<ReturnType<typeof negotiating>>) => test.negotiator.end('call-1')],
      ['a local termination', (test: Awaited<ReturnType<typeof negotiating>>) => test.negotiator.terminateLocally('call-1')],
      ['dispose', async (test: Awaited<ReturnType<typeof negotiating>>) => test.negotiator.dispose()],
    ])('leaves no timer behind after %s during the window', async (_name, stop) => {
      const test = await negotiating();
      test.connection.state('failed'); await settle();
      expect(jest.getTimerCount()).toBe(1);
      await stop(test); await settle();
      expect(jest.getTimerCount()).toBe(0);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(test.calls.terminateLocally).not.toHaveBeenCalled();
      expect(test.connection.close).toHaveBeenCalledTimes(1);
    });
  });
});
