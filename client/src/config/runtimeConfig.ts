import { DEFAULT_CONNECTION_HELPER } from '../calls/connectionHelper';
export interface ClientRuntimeConfig {
  baseUrl: string;
  settings: { disableLog: boolean };
  /** K3-209 D (ADR 0011): this build may send files up to 25 MiB and offer 1, 3 or 7 days. Receiving them needs no flag. */
  largeFiles: boolean;
  webrtc: {
    iceServers: RTCIceServer[];
    iceTransportPolicy: RTCIceTransportPolicy;
    /** Calls milestone 3: servers added when the user turns the connection helper on. */
    connectionHelper: RTCIceServer[];
  };
}

const parseIceServers = (raw: string | undefined): RTCIceServer[] => {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is RTCIceServer => {
      if (!value || typeof value !== 'object') return false;
      const server = value as { urls?: unknown; username?: unknown; credential?: unknown };
      const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
      return urls.length > 0 && urls.every((url) => typeof url === 'string' && /^(stun|stuns|turn|turns):/i.test(url)) &&
        (server.username === undefined || typeof server.username === 'string') && (server.credential === undefined || typeof server.credential === 'string');
    });
  } catch {
    return [];
  }
};

const parseIcePolicy = (raw: string | undefined): RTCIceTransportPolicy =>
  raw === 'relay' ? 'relay' : 'all';

export const getRuntimeConfig = (): ClientRuntimeConfig => {
  const developmentBuild = process.env.NODE_ENV !== 'production';
  const webrtc: ClientRuntimeConfig['webrtc'] = {
    iceServers: parseIceServers(process.env.CHATE2EE_ICE_SERVERS),
    iceTransportPolicy: parseIcePolicy(process.env.CHATE2EE_ICE_TRANSPORT_POLICY),
    connectionHelper: process.env.CHATE2EE_CONNECTION_HELPER_ICE_SERVERS ? parseIceServers(process.env.CHATE2EE_CONNECTION_HELPER_ICE_SERVERS) : [...DEFAULT_CONNECTION_HELPER],
  };

  const configuredApiUrl = process.env.CHATE2EE_API_URL?.trim();
  const defaultApiUrl = developmentBuild ? 'http://localhost:3001' : (typeof window === 'undefined' ? '' : window.location.origin);

  return {
    baseUrl: configuredApiUrl || defaultApiUrl,
    settings: {
      disableLog: !developmentBuild || process.env.CHATE2EE_ENABLE_DEBUG_LOGS !== 'true',
    },
    largeFiles: process.env.K3NCRYPT_FILES_RETENTION_CHOICE === 'on',
    webrtc,
  };
};
