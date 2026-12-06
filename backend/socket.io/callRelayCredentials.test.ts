import { callRelayConfigured, callRelayProvider, mintCallRelayCredentials, relayServersFrom } from './callRelayCredentials';

const env = { K3NCRYPT_TURN_KEY_ID: 'turnkey_0123456789', K3NCRYPT_TURN_API_TOKEN: 't'.repeat(40) } as NodeJS.ProcessEnv;

describe('call relay credentials', () => {
  it('stays off and makes no request unless both Cloudflare values are set', async () => {
    const fetchImpl = jest.fn();
    expect(callRelayConfigured({} as NodeJS.ProcessEnv)).toBe(false);
    expect(callRelayConfigured({ K3NCRYPT_TURN_KEY_ID: 'turnkey_0123456789' } as NodeJS.ProcessEnv)).toBe(false);
    await expect(mintCallRelayCredentials({} as NodeJS.ProcessEnv, fetchImpl)).resolves.toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('asks Cloudflare for short-lived credentials and keeps only TURN entries', async () => {
    const fetchImpl = jest.fn(async () => ({ ok: true, json: async () => ({ iceServers: [{
      urls: ['stun:stun.cloudflare.com:3478', 'turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp', 'javascript:alert(1)'],
      username: 'u', credential: 'c' }] }) }));
    await expect(mintCallRelayCredentials(env, fetchImpl)).resolves.toEqual([{ urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'], username: 'u', credential: 'c' }]);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, { body: string; headers: Record<string, string> }];
    expect(url).toBe('https://rtc.live.cloudflare.com/v1/turn/keys/turnkey_0123456789/credentials/generate-ice-servers');
    expect(JSON.parse(init.body)).toEqual({ ttl: 600 });
    expect(init.headers.Authorization).toBe(`Bearer ${'t'.repeat(40)}`);
  });

  it('fails closed to no relay on an error or an unexpected answer', async () => {
    await expect(mintCallRelayCredentials(env, jest.fn(async () => ({ ok: false, json: async () => ({}) })))).resolves.toEqual([]);
    await expect(mintCallRelayCredentials(env, jest.fn(async () => { throw new Error('offline'); }))).resolves.toEqual([]);
    expect(relayServersFrom({ iceServers: { urls: 'turn:turn.cloudflare.com:3478', username: 1, credential: 'c' } })).toEqual([]);
    expect(relayServersFrom({ iceServers: { urls: 'turn:turn.cloudflare.com:3478', username: 'u', credential: 'c' } }))
      .toEqual([{ urls: ['turn:turn.cloudflare.com:3478'], username: 'u', credential: 'c' }]);
  });
});

// K3-106: a static TURN provider (ExpressTURN free) from the environment. Cloudflare wins when both are set.
describe('static call relay', () => {
  const staticEnv = {
    K3NCRYPT_TURN_STATIC_URLS: 'turn:free.expressturn.com:3478?transport=udp,turn:free.expressturn.com:3478?transport=tcp',
    K3NCRYPT_TURN_STATIC_USERNAME: 'static-user-fixture', K3NCRYPT_TURN_STATIC_CREDENTIAL: 'static-credential-fixture',
  } as NodeJS.ProcessEnv;

  it('issues the static servers without any network request', async () => {
    const fetchImpl = jest.fn();
    expect(callRelayConfigured(staticEnv)).toBe(true);
    await expect(mintCallRelayCredentials(staticEnv, fetchImpl)).resolves.toEqual([{
      urls: ['turn:free.expressturn.com:3478?transport=udp', 'turn:free.expressturn.com:3478?transport=tcp'],
      username: 'static-user-fixture', credential: 'static-credential-fixture' }]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('trims spaces around the URLs and drops anything that is not a turn:/turns: URL', async () => {
    const value = { ...staticEnv, K3NCRYPT_TURN_STATIC_URLS: ' turn:free.expressturn.com:3478?transport=udp , stun:x.example:3478, javascript:alert(1) ' };
    await expect(mintCallRelayCredentials(value, jest.fn())).resolves.toEqual([{ urls: ['turn:free.expressturn.com:3478?transport=udp'],
      username: 'static-user-fixture', credential: 'static-credential-fixture' }]);
  });

  it.each([
    ['no URLs', { K3NCRYPT_TURN_STATIC_URLS: '' }],
    ['only invalid URLs', { K3NCRYPT_TURN_STATIC_URLS: 'stun:x.example:3478' }],
    ['no username', { K3NCRYPT_TURN_STATIC_USERNAME: '' }],
    ['no credential', { K3NCRYPT_TURN_STATIC_CREDENTIAL: undefined }],
    ['an oversize credential', { K3NCRYPT_TURN_STATIC_CREDENTIAL: 'c'.repeat(513) }],
    ['an oversize username', { K3NCRYPT_TURN_STATIC_USERNAME: 'u'.repeat(513) }],
    ['URLs that are only commas and spaces', { K3NCRYPT_TURN_STATIC_URLS: ' , ,  ' }],
  ])('stays off with %s', async (_name, change) => {
    const value = { ...staticEnv, ...change } as NodeJS.ProcessEnv;
    expect(callRelayConfigured(value)).toBe(false);
    await expect(mintCallRelayCredentials(value, jest.fn())).resolves.toEqual([]);
  });

  it('uses Cloudflare when both providers are set, and does not fall back to static on a Cloudflare error', async () => {
    const both = { ...env, ...staticEnv } as NodeJS.ProcessEnv;
    const fetchImpl = jest.fn(async () => ({ ok: true, json: async () => ({ iceServers: [{ urls: ['turn:turn.cloudflare.com:3478'], username: 'u', credential: 'c' }] }) }));
    await expect(mintCallRelayCredentials(both, fetchImpl)).resolves.toEqual([{ urls: ['turn:turn.cloudflare.com:3478'], username: 'u', credential: 'c' }]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await expect(mintCallRelayCredentials(both, jest.fn(async () => ({ ok: false, json: async () => ({}) })))).resolves.toEqual([]);
  });

  it('keeps turns: URLs and at most 6 URLs', async () => {
    const many = Array.from({ length: 8 }, (_, i) => `turns:relay${i}.example:443?transport=tcp`).join(',');
    const [server] = await mintCallRelayCredentials({ ...staticEnv, K3NCRYPT_TURN_STATIC_URLS: many } as NodeJS.ProcessEnv, jest.fn());
    expect(server.urls).toEqual(Array.from({ length: 6 }, (_, i) => `turns:relay${i}.example:443?transport=tcp`));
  });

  it('uses static when Cloudflare is only half set (a key id without a token, or a short token)', async () => {
    for (const half of [{ K3NCRYPT_TURN_KEY_ID: env.K3NCRYPT_TURN_KEY_ID }, { ...env, K3NCRYPT_TURN_API_TOKEN: 'short' }]) {
      const value = { ...half, ...staticEnv } as NodeJS.ProcessEnv;
      const fetchImpl = jest.fn();
      expect(callRelayProvider(value)).toBe('static');
      await expect(mintCallRelayCredentials(value, fetchImpl)).resolves.toEqual([expect.objectContaining({ username: 'static-user-fixture' })]);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('does not fall back to static when the Cloudflare request throws', async () => {
    const both = { ...env, ...staticEnv } as NodeJS.ProcessEnv;
    await expect(mintCallRelayCredentials(both, jest.fn(async () => { throw new Error('offline'); }))).resolves.toEqual([]);
  });

  it('names the provider in use for the startup log, never a value', () => {
    expect(callRelayProvider({} as NodeJS.ProcessEnv)).toBe('off');
    expect(callRelayProvider(staticEnv)).toBe('static');
    expect(callRelayProvider(env)).toBe('cloudflare');
    expect(callRelayProvider({ ...env, ...staticEnv } as NodeJS.ProcessEnv)).toBe('cloudflare');
  });
});
