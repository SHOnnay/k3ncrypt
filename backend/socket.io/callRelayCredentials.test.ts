import { callRelayConfigured, mintCallRelayCredentials, relayServersFrom } from './callRelayCredentials';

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
