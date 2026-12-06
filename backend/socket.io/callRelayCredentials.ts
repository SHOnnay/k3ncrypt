/**
 * TURN servers for calls that cannot connect directly. Issued only for a proven device on a socket that currently owns
 * the call's room (the existing authorized call-relay path). Two providers:
 * - Cloudflare Realtime TURN (short-lived credentials): K3NCRYPT_TURN_KEY_ID + K3NCRYPT_TURN_API_TOKEN. Wins when set.
 * - K3-106, a static provider (ExpressTURN free): K3NCRYPT_TURN_STATIC_URLS (comma-separated turn:/turns: URLs),
 *   K3NCRYPT_TURN_STATIC_USERNAME, K3NCRYPT_TURN_STATIC_CREDENTIAL. The login is long-lived and the same for every call.
 * Off when neither is complete. The provider sees the two devices' IP addresses and the call timing and volume; media
 * stays end-to-end encrypted (DTLS-SRTP), so it never sees content.
 */
export const CALL_RELAY_TTL_SECONDS = 600;
const MINT_TIMEOUT_MS = 4_000;

export type RelayIceServer = { urls: string[]; username: string; credential: string };
type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

const cloudflareConfigured = (env: NodeJS.ProcessEnv): boolean =>
  /^[A-Za-z0-9_-]{8,128}$/.test(env.K3NCRYPT_TURN_KEY_ID ?? '') && (env.K3NCRYPT_TURN_API_TOKEN ?? '').length >= 16;

/** The static provider's servers, through the same filter as Cloudflare's answer; [] when incomplete. */
export const staticRelayServers = (env: NodeJS.ProcessEnv = process.env): RelayIceServer[] => {
  const urls = (env.K3NCRYPT_TURN_STATIC_URLS ?? '').split(',').map((url) => url.trim()).filter(Boolean);
  const username = env.K3NCRYPT_TURN_STATIC_USERNAME ?? '';
  const credential = env.K3NCRYPT_TURN_STATIC_CREDENTIAL ?? '';
  if (!urls.length || !username || !credential) return [];
  return relayServersFrom({ iceServers: [{ urls, username, credential }] });
};

/** Which provider calls use, for the startup log: a name only, never a value. A half-set Cloudflare counts as unset. */
export const callRelayProvider = (env: NodeJS.ProcessEnv = process.env): 'cloudflare' | 'static' | 'off' =>
  cloudflareConfigured(env) ? 'cloudflare' : staticRelayServers(env).length > 0 ? 'static' : 'off';

export const callRelayConfigured = (env: NodeJS.ProcessEnv = process.env): boolean => callRelayProvider(env) !== 'off';

/** Keeps only turn:/turns: entries with string credentials; STUN is already a client default. */
export const relayServersFrom = (body: unknown): RelayIceServer[] => {
  const raw = (body as { iceServers?: unknown } | null)?.iceServers;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const out: RelayIceServer[] = [];
  for (const entry of list.slice(0, 4)) {
    const value = entry as { urls?: unknown; username?: unknown; credential?: unknown } | null;
    if (!value || typeof value.username !== 'string' || typeof value.credential !== 'string' || value.username.length > 512 || value.credential.length > 512) continue;
    const urls = (Array.isArray(value.urls) ? value.urls : [value.urls]).filter((url): url is string =>
      typeof url === 'string' && url.length <= 256 && /^turns?:[A-Za-z0-9.-]+(:\d{2,5})?(\?transport=(udp|tcp))?$/.test(url));
    if (urls.length) out.push({ urls: urls.slice(0, 6), username: value.username, credential: value.credential });
  }
  return out;
};

export const mintCallRelayCredentials = async (env: NodeJS.ProcessEnv = process.env, fetchImpl: Fetch = fetch as unknown as Fetch): Promise<RelayIceServer[]> => {
  // Cloudflare wins when both are set; a Cloudflare error does not switch providers (owner rule).
  if (!cloudflareConfigured(env)) return staticRelayServers(env);
  try {
    const response = await fetchImpl(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.K3NCRYPT_TURN_KEY_ID!)}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.K3NCRYPT_TURN_API_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl: CALL_RELAY_TTL_SECONDS }),
      signal: AbortSignal.timeout(MINT_TIMEOUT_MS),
    });
    return response.ok ? relayServersFrom(await response.json()) : [];
  } catch {
    return [];
  }
};
