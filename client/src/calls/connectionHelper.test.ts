import { CONNECTION_STALL_MS, DEFAULT_CONNECTION_HELPER, callIceConfig, callIceServers, callRelayForCall, resetCallRelayCacheForTest, connectionHelperProvider, connectionStalled } from './connectionHelper';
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
    // No TURN available: the call still works with the normal policy.
    expect(callIceConfig([], true, DEFAULT_CONNECTION_HELPER, [], true).iceTransportPolicy).toBe('all');
    // Helper off: no third-party server at all.
    expect(callIceConfig([], false, DEFAULT_CONNECTION_HELPER, turn, true)).toEqual({ iceServers: [], iceTransportPolicy: 'all' });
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
