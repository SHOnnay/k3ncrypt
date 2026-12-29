import { getRuntimeConfig } from './runtimeConfig';

describe('getRuntimeConfig', () => {
  const original = { ...process.env };
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');

  afterEach(() => {
    process.env = { ...original };
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });

  it('defaults to no external ICE servers and privacy-minimal logging', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.CHATE2EE_ICE_SERVERS;
    delete process.env.CHATE2EE_ICE_TRANSPORT_POLICY;
    delete process.env.CHATE2EE_ENABLE_DEBUG_LOGS;
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { origin: 'https://app.example.test' } } });
    expect(getRuntimeConfig()).toEqual(expect.objectContaining({
      baseUrl: 'https://app.example.test',
      settings: { disableLog: true },
      // The connection helper's servers are configured but used only when the user turns it on.
      webrtc: { iceServers: [], iceTransportPolicy: 'all', connectionHelper: [{ urls: 'stun:stun.cloudflare.com:3478' }] },
    }));
  });

  it('uses localhost defaults only in non-production builds', () => {
    process.env.NODE_ENV = 'development';
    delete process.env.CHATE2EE_API_URL;
    expect(getRuntimeConfig().baseUrl).toBe('http://localhost:3001');
    process.env.CHATE2EE_API_URL = 'https://api.example.test';
    expect(getRuntimeConfig().baseUrl).toBe('https://api.example.test');
  });

  it('accepts explicitly configured ICE servers and relay-only policy', () => {
    process.env.CHATE2EE_ICE_SERVERS = '[{"urls":"turn:turn.example.test"}]';
    process.env.CHATE2EE_ICE_TRANSPORT_POLICY = 'relay';
    expect(getRuntimeConfig().webrtc).toEqual({
      iceServers: [{ urls: 'turn:turn.example.test' }],
      iceTransportPolicy: 'relay',
      connectionHelper: [{ urls: 'stun:stun.cloudflare.com:3478' }],
    });
  });

  // Calls milestone 3: the helper can point at a self-hosted coturn.
  it('accepts a configured connection helper server', () => {
    process.env.CHATE2EE_CONNECTION_HELPER_ICE_SERVERS = JSON.stringify([{ urls: 'turn:pi.example:3478', username: 'k3n', credential: 'secret' }, { urls: 'http://not-ice' }]);
    expect(getRuntimeConfig().webrtc.connectionHelper).toEqual([{ urls: 'turn:pi.example:3478', username: 'k3n', credential: 'secret' }]);
    delete process.env.CHATE2EE_CONNECTION_HELPER_ICE_SERVERS;
  });

  it('fails closed to an empty ICE list when JSON is malformed', () => {
    process.env.CHATE2EE_ICE_SERVERS = 'not-json';
    expect(getRuntimeConfig().webrtc?.iceServers).toEqual([]);
  });

  it('rejects invalid ICE URLs and malformed TURN credentials', () => {
    process.env.CHATE2EE_ICE_SERVERS = '[{"urls":"https://not-an-ice-server"},{"urls":"turn:relay.example.test","credential":4}]';
    expect(getRuntimeConfig().webrtc.iceServers).toEqual([]);
  });

  // K3-209 D (ADR 0011): the writer follows the relay's own flag, and only its exact "on".
  it.each([[undefined, false], ['', false], ['off', false], ['true', false], ['ON', false], ['on', true]])('larger files with K3NCRYPT_FILES_RETENTION_CHOICE=%s: %s', (value, expected) => {
    if (value === undefined) delete process.env.K3NCRYPT_FILES_RETENTION_CHOICE; else process.env.K3NCRYPT_FILES_RETENTION_CHOICE = value;
    expect(getRuntimeConfig().largeFiles).toBe(expected);
  });
});
