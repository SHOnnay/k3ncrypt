import { nextKeepAliveDelay, pingOnce, selfKeepAliveUrl, startSelfKeepAlive, SELF_KEEPALIVE_INTERVAL_MS, SELF_KEEPALIVE_JITTER_MS } from './selfKeepAlive';

describe('relay self keep-alive', () => {
  it('is off unless an https /api/health URL is configured', () => {
    expect(selfKeepAliveUrl({} as NodeJS.ProcessEnv)).toBeUndefined();
    expect(selfKeepAliveUrl({ K3NCRYPT_SELF_KEEPALIVE_URL: 'http://k3ncrypt.onrender.com/api/health' } as NodeJS.ProcessEnv)).toBeUndefined();
    expect(selfKeepAliveUrl({ K3NCRYPT_SELF_KEEPALIVE_URL: 'https://k3ncrypt.onrender.com/api/ready' } as NodeJS.ProcessEnv)).toBeUndefined();
    expect(selfKeepAliveUrl({ K3NCRYPT_SELF_KEEPALIVE_URL: 'https://k3ncrypt.onrender.com/api/health?id=1' } as NodeJS.ProcessEnv)).toBeUndefined();
    expect(selfKeepAliveUrl({ K3NCRYPT_SELF_KEEPALIVE_URL: 'https://k3ncrypt.onrender.com/api/health' } as NodeJS.ProcessEnv)).toBe('https://k3ncrypt.onrender.com/api/health');
  });

  it('waits 10 minutes plus or minus 60 s', () => {
    expect(nextKeepAliveDelay(() => 0)).toBe(SELF_KEEPALIVE_INTERVAL_MS - SELF_KEEPALIVE_JITTER_MS);
    expect(nextKeepAliveDelay(() => 0.5)).toBe(SELF_KEEPALIVE_INTERVAL_MS);
    expect(nextKeepAliveDelay(() => 1)).toBe(SELF_KEEPALIVE_INTERVAL_MS + SELF_KEEPALIVE_JITTER_MS);
  });

  it('sends a bare GET and never throws on failure', async () => {
    const fetchImpl = jest.fn(async () => { throw new Error('down'); });
    await expect(pingOnce('https://k3ncrypt.onrender.com/api/health', fetchImpl)).resolves.toBe(false);
    const init = (fetchImpl.mock.calls[0] as unknown as [string, Record<string, unknown>])[1];
    expect(Object.keys(init).sort()).toEqual(['method', 'redirect', 'signal']);
    expect(init.method).toBe('GET');
  });

  it('keeps pinging on schedule after failures, and stops when asked', async () => {
    jest.useFakeTimers();
    try {
      const fetchImpl = jest.fn(async () => { throw new Error('down'); });
      const stop = startSelfKeepAlive({ K3NCRYPT_SELF_KEEPALIVE_URL: 'https://k3ncrypt.onrender.com/api/health' } as NodeJS.ProcessEnv, fetchImpl, () => 0.5);
      await jest.advanceTimersByTimeAsync(SELF_KEEPALIVE_INTERVAL_MS * 3);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      stop();
      await jest.advanceTimersByTimeAsync(SELF_KEEPALIVE_INTERVAL_MS * 3);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    } finally { jest.useRealTimers(); }
  });
});
