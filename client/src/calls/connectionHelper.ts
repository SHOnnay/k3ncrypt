import { getRuntimeConfig } from '../config/runtimeConfig';
/**
 * The connection helper. On by default since 2026-11-29 (it can be turned off). Calls ask a STUN server
 * for this device's public address, which helps two devices on different home networks find each other.
 * That server sees only the device's IP address, not who is called or anything said. The server list is
 * configurable at build time (CHATE2EE_CONNECTION_HELPER_ICE_SERVERS, same JSON as CHATE2EE_ICE_SERVERS), for
 * example a self-hosted coturn: [{"urls":"turn:pi.example:3478","username":"…","credential":"…"}].
 */
export const DEFAULT_CONNECTION_HELPER: readonly RTCIceServer[] = Object.freeze([{ urls: 'stun:stun.cloudflare.com:3478' }]);
export const CONNECTION_STALL_MS = 12_000;

export const callIceServers = (base: readonly RTCIceServer[], helperOn: boolean, helper: readonly RTCIceServer[] = DEFAULT_CONNECTION_HELPER): RTCIceServer[] =>
  helperOn ? [...base, ...helper] : [...base];

export const CALL_RELAY_WAIT_MS = 1_500;
let relayKnownAbsent = false;

/**
 * TURN for this call, never delaying setup by more than CALL_RELAY_WAIT_MS. Once the relay answers that it has no TURN,
 * later calls in this page load skip the request entirely.
 */
export const callRelayForCall = async (source: { requestCallRelay(): Promise<RTCIceServer[]> }, waitMs = CALL_RELAY_WAIT_MS): Promise<RTCIceServer[]> => {
  if (relayKnownAbsent) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const answer = await Promise.race([
    source.requestCallRelay().then((servers) => ({ servers })),
    new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), waitMs); }),
  ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
  if (answer && answer.servers.length === 0) relayKnownAbsent = true;
  return answer?.servers ?? [];
};
export const resetCallRelayCacheForTest = (): void => { relayKnownAbsent = false; };

/**
 * 2026-11-29 (owner option A): STUN is on by default; short-lived TURN from the relay is the automatic fallback.
 * "Always relay calls" sends media only through TURN, so the contact never learns this device's IP address; when no TURN
 * is available it falls back to the normal policy rather than making the call impossible.
 */
export const callIceConfig = (base: readonly RTCIceServer[], helperOn: boolean, helper: readonly RTCIceServer[], relay: readonly RTCIceServer[],
  alwaysRelay: boolean, policy: RTCIceTransportPolicy = 'all'): { iceServers: RTCIceServer[]; iceTransportPolicy: RTCIceTransportPolicy } => {
  const iceServers = helperOn ? [...base, ...helper, ...relay] : [...base];
  return { iceServers, iceTransportPolicy: helperOn && alwaysRelay && relay.length > 0 ? 'relay' : policy };
};

/** A call stuck on "Connecting" (or whose connection failed) with the helper off can offer to turn it on. */
export const connectionStalled = (state: string, connectingSince: number, now: number, helperOn: boolean): boolean =>
  !helperOn && (state === 'ice-failed' || (state === 'connecting' && now - connectingSince > CONNECTION_STALL_MS));

/** Names the helper's provider in plain words for Settings, from the configured server's host. */
export const connectionHelperProvider = (servers: readonly RTCIceServer[] = getRuntimeConfig().webrtc.connectionHelper): string => {
  const first = servers[0]?.urls; const url = Array.isArray(first) ? first[0] : first;
  const host = url?.replace(/^(stun|stuns|turn|turns):/i, '').split(/[:?]/)[0] ?? '';
  if (/cloudflare\.com$/i.test(host)) return 'Cloudflare';
  if (/google\.com$/i.test(host)) return 'Google';
  return host || 'not set';
};
