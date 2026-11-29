/**
 * Short-lived TURN credentials (Cloudflare Realtime TURN, free tier) for calls that cannot connect directly.
 * Minted only for a proven device on a socket that currently owns the call's room; off unless both
 * K3NCRYPT_TURN_KEY_ID and K3NCRYPT_TURN_API_TOKEN are set. Cloudflare sees the two devices' IP addresses and the call
 * timing and volume; media stays end-to-end encrypted (DTLS-SRTP), so it never sees content.
 */
export const CALL_RELAY_TTL_SECONDS = 600;
const MINT_TIMEOUT_MS = 4_000;

export type RelayIceServer = { urls: string[]; username: string; credential: string };
type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

export const callRelayConfigured = (env: NodeJS.ProcessEnv = process.env): boolean =>
  /^[A-Za-z0-9_-]{8,128}$/.test(env.K3NCRYPT_TURN_KEY_ID ?? '') && (env.K3NCRYPT_TURN_API_TOKEN ?? '').length >= 16;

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
  if (!callRelayConfigured(env)) return [];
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
