import { CALL_RELAY_REQUIRED_WAIT_MS, CALL_RELAY_WAIT_MS, CONNECTION_STALL_MS, RELAY_NEEDS_HELPER_MESSAGE, RELAY_UNAVAILABLE_MESSAGE, callConnectionConfig, DEFAULT_CONNECTION_HELPER, callIceConfig, callIceServers, callRelayForCall, resetCallRelayCacheForTest, connectionHelperProvider, connectionStalled } from './connectionHelper';
import { defaultPrivacyPreferences } from '../product/preferences';

// The connection helper (STUN) is on by default since 2026-11-29; relay TURN is a fallback and adds no server when the helper is off.
describe('connection helper', () => {
  it('adds the helper servers only when on', () => {
    const base = [{ urls: 'turn:relay.example:3478', username: 'u', credential: 'c' }];
    expect(callIceServers(base, false)).toEqual(base);
    expect(callIceServers(base, true)).toEqual([...base, ...DEFAULT_CONNECTION_HELPER]);
    expect(callIceServers([], true, [{ urls: 'turn:pi.local:3478', username: 'k', credential: 's' }])).toEqual([{ urls: 'turn:pi.local:3478', username: 'k', credential: 's' }]);
    expect(DEFAULT_CONNECTION_HELPER).toEqual([{ urls: 'stun:stun.cloudflare.com:3478' }]);
    expect(defaultPrivacyPreferences.connectionHelper).toBe(true);
    expect(defaultPrivacyPreferences.alwaysRelayCalls).toBe(false);
  });

  it('never delays call setup for TURN beyond the cap, and stops asking once the relay has none', async () => {
    resetCallRelayCacheForTest();
    const slow = { requestCallRelay: () => new Promise<RTCIceServer[]>(() => undefined) };
    await expect(callRelayForCall(slow, 20)).resolves.toEqual([]);
    const none = { requestCallRelay: jest.fn(async () => [] as RTCIceServer[]) };
    await expect(callRelayForCall(none)).resolves.toEqual([]);
    await expect(callRelayForCall(none)).resolves.toEqual([]);
    expect(none.requestCallRelay).toHaveBeenCalledTimes(1);
    resetCallRelayCacheForTest();
    const turn = [{ urls: ['turn:turn.cloudflare.com:3478'], username: 'u', credential: 'c' }];
    await expect(callRelayForCall({ requestCallRelay: async () => turn })).resolves.toEqual(turn);
  });

  it('adds relay TURN as a fallback and forces relay only when asked and available', () => {
    const turn = [{ urls: ['turn:turn.cloudflare.com:3478'], username: 'u', credential: 'c' }];
    expect(callIceConfig([], true, DEFAULT_CONNECTION_HELPER, turn, false)).toEqual({ iceServers: [...DEFAULT_CONNECTION_HELPER, ...turn], iceTransportPolicy: 'all' });
    expect(callIceConfig([], true, DEFAULT_CONNECTION_HELPER, turn, true).iceTransportPolicy).toBe('relay');
    // Helper off: no third-party server at all.
    expect(callIceConfig([], false, DEFAULT_CONNECTION_HELPER, turn, false)).toEqual({ iceServers: [], iceTransportPolicy: 'all' });
  });

  it('K3-803: "Always relay calls" is relay-only or no call, never a direct one', () => {
    const turn = [{ urls: ['turn:turn.cloudflare.com:3478'], username: 'u', credential: 'c' }];
    for (const relay of [[], [{ urls: 'stun:stun.example:3478' }]] as RTCIceServer[][]) {
      expect(() => callIceConfig([], true, DEFAULT_CONNECTION_HELPER, relay, true)).toThrow(RELAY_UNAVAILABLE_MESSAGE);
      expect(callIceConfig([], true, DEFAULT_CONNECTION_HELPER, relay, false).iceTransportPolicy).toBe('all');
    }
    expect(() => callIceConfig([], false, DEFAULT_CONNECTION_HELPER, turn, true)).toThrow(RELAY_NEEDS_HELPER_MESSAGE);
    // A TURN server set at build time is enough, with the helper on or off.
    expect(callIceConfig(turn, false, DEFAULT_CONNECTION_HELPER, [], true)).toEqual({ iceServers: turn, iceTransportPolicy: 'relay' });
    expect(callIceConfig(turn, true, DEFAULT_CONNECTION_HELPER, [], true).iceTransportPolicy).toBe('relay');
  });

  describe('K3-803: one call\'s configuration', () => {
    const webrtc = { iceServers: [], connectionHelper: DEFAULT_CONNECTION_HELPER, iceTransportPolicy: 'all' as const };
    const turn = [{ urls: ['turn:relay.example:3478'], username: 'u', credential: 'c' }];
    const relayed = { connectionHelper: true, alwaysRelayCalls: true }, normal = { connectionHelper: true, alwaysRelayCalls: false };
    beforeEach(() => resetCallRelayCacheForTest());
    afterEach(() => jest.useRealTimers());

    it('waits for a slow relay and then connects through it only', async () => {
      jest.useFakeTimers();
      const slow = { requestCallRelay: () => new Promise<RTCIceServer[]>((resolve) => { setTimeout(() => resolve(turn), CALL_RELAY_WAIT_MS + 2_000); }) };
      const config = callConnectionConfig(slow, webrtc, relayed);
      await jest.advanceTimersByTimeAsync(CALL_RELAY_WAIT_MS + 2_000);
      await expect(config).resolves.toMatchObject({ iceTransportPolicy: 'relay' });
    });

    it('stops the call when the relay never answers; a normal call goes on without it', async () => {
      jest.useFakeTimers();
      const silent = { requestCallRelay: () => new Promise<RTCIceServer[]>(() => undefined) };
      const stopped = expect(callConnectionConfig(silent, webrtc, relayed)).rejects.toThrow(RELAY_UNAVAILABLE_MESSAGE);
      await jest.advanceTimersByTimeAsync(CALL_RELAY_REQUIRED_WAIT_MS); await stopped;
      const direct = callConnectionConfig(silent, webrtc, normal);
      await jest.advanceTimersByTimeAsync(CALL_RELAY_WAIT_MS);
      await expect(direct).resolves.toMatchObject({ iceTransportPolicy: 'all' });
    });

    it('asks again after an empty answer, so one failed request does not block every later call', async () => {
      const answers = [[], [], turn]; const seen: boolean[] = [];
      const source = { requestCallRelay: jest.fn(async () => answers.shift()!) };
      await expect(callConnectionConfig(source, webrtc, normal)).resolves.toMatchObject({ iceTransportPolicy: 'all' });
      await expect(callConnectionConfig(source, webrtc, relayed, (value) => seen.push(value))).rejects.toThrow(RELAY_UNAVAILABLE_MESSAGE);
      await expect(callConnectionConfig(source, webrtc, relayed, (value) => seen.push(value))).resolves.toMatchObject({ iceTransportPolicy: 'relay' });
      expect(seen).toEqual([false, true]);
    });

    it('asks nobody and connects nowhere with the helper off', async () => {
      const source = { requestCallRelay: jest.fn(async () => turn) };
      await expect(callConnectionConfig(source, webrtc, { connectionHelper: false, alwaysRelayCalls: true })).rejects.toThrow(RELAY_NEEDS_HELPER_MESSAGE);
      expect(source.requestCallRelay).not.toHaveBeenCalled();
    });
  });

  it('names the provider in plain words', () => {
    expect(connectionHelperProvider(DEFAULT_CONNECTION_HELPER)).toBe('Cloudflare');
    expect(connectionHelperProvider([{ urls: ['stun:stun.l.google.com:19302'] }])).toBe('Google');
    expect(connectionHelperProvider([{ urls: 'turn:pi.home.example:3478?transport=udp' }])).toBe('pi.home.example');
  });

  it('calls a connection stalled only after the limit, while connecting, with the helper off', () => {
    expect(connectionStalled('connecting', 0, CONNECTION_STALL_MS + 1, false)).toBe(true);
    expect(connectionStalled('connecting', 0, CONNECTION_STALL_MS - 1, false)).toBe(false);
    expect(connectionStalled('connecting', 0, CONNECTION_STALL_MS + 1, true)).toBe(false);
    expect(connectionStalled('connected', 0, CONNECTION_STALL_MS + 1, false)).toBe(false);
    expect(connectionStalled('ice-failed', 0, 0, false)).toBe(true);
  });
});
