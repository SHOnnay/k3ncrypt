/**
 * Keeps a free Render instance from sleeping by calling its own public health URL through Render's front door.
 * Off unless K3NCRYPT_SELF_KEEPALIVE_URL is an https URL ending in /api/health. GET only, no body, no identifiers,
 * 10 s timeout; failures are ignored (never logged with addresses, never thrown).
 */
export const SELF_KEEPALIVE_INTERVAL_MS = 10 * 60_000;
export const SELF_KEEPALIVE_JITTER_MS = 60_000;
export const SELF_KEEPALIVE_TIMEOUT_MS = 10_000;

type Fetch = (url: string, init: { method: 'GET'; signal: AbortSignal; redirect: 'error' }) => Promise<unknown>;

export const selfKeepAliveUrl = (env: NodeJS.ProcessEnv = process.env): string | undefined => {
  const value = env.K3NCRYPT_SELF_KEEPALIVE_URL?.trim();
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.pathname === '/api/health' && !url.search && !url.username && !url.password ? url.toString() : undefined;
  } catch { return undefined; }
};

/** Next delay: the interval plus or minus up to the jitter. */
export const nextKeepAliveDelay = (random: () => number = Math.random): number =>
  SELF_KEEPALIVE_INTERVAL_MS + Math.round((random() * 2 - 1) * SELF_KEEPALIVE_JITTER_MS);

export const pingOnce = async (url: string, fetchImpl: Fetch = fetch as unknown as Fetch): Promise<boolean> => {
  try {
    await fetchImpl(url, { method: 'GET', signal: AbortSignal.timeout(SELF_KEEPALIVE_TIMEOUT_MS), redirect: 'error' });
    return true;
  } catch {
    return false;
  }
};

/** Starts the loop if configured; returns a stop function. Timers do not keep the process alive. */
export const startSelfKeepAlive = (env: NodeJS.ProcessEnv = process.env, fetchImpl?: Fetch, random?: () => number): (() => void) => {
  const url = selfKeepAliveUrl(env);
  if (!url) return () => undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const schedule = (): void => {
    if (stopped) return;
    timer = setTimeout(() => { void pingOnce(url, fetchImpl).finally(schedule); }, nextKeepAliveDelay(random));
    (timer as unknown as { unref?: () => void }).unref?.();
  };
  schedule();
  return () => { stopped = true; if (timer) clearTimeout(timer); };
};
