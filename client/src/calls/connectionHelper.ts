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
/** With "Always relay calls" there is no other way to connect, so the call waits longer for the relay's answer. */
export const CALL_RELAY_REQUIRED_WAIT_MS = 6_000;
let relayKnownAbsent = false;

/**
 * TURN for this call, never delaying setup by more than CALL_RELAY_WAIT_MS. Once the relay answers that it has no TURN,
 * later calls in this page load skip the request entirely. A call that needs the relay always asks again: an empty answer
 * can also mean that the request failed.
 */
export const callRelayForCall = async (source: { requestCallRelay(): Promise<RTCIceServer[]> }, waitMs = CALL_RELAY_WAIT_MS, required = false): Promise<RTCIceServer[]> => {
  if (relayKnownAbsent && !required) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const answer = await Promise.race([
    source.requestCallRelay().then((servers) => ({ servers })),
    new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), waitMs); }),
  ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
  if (answer) relayKnownAbsent = answer.servers.length === 0;
  return answer?.servers ?? [];
};
export const resetCallRelayCacheForTest = (): void => { relayKnownAbsent = false; };

export const hasRelayServer = (servers: readonly RTCIceServer[]): boolean =>
  servers.some((server) => [server.urls].flat().some((url) => typeof url === 'string' && /^turns?:/i.test(url)));

export const CALL_RELAY_UNAVAILABLE = 'CALL_RELAY_UNAVAILABLE';
export const RELAY_UNAVAILABLE_MESSAGE = 'The call was stopped so your contact doesn’t see your IP address: the relay server didn’t answer. Try again, or turn off “Always relay calls” in Settings.';
export const RELAY_NEEDS_HELPER_MESSAGE = '“Always relay calls” needs the connection helper. Turn the helper on in Settings, or turn off “Always relay calls”.';
export class CallRelayUnavailableError extends Error {
  readonly safeDiagnosticCode = CALL_RELAY_UNAVAILABLE;
  constructor(helperOn: boolean) { super(helperOn ? RELAY_UNAVAILABLE_MESSAGE : RELAY_NEEDS_HELPER_MESSAGE); this.name = 'CallRelayUnavailableError'; }
}
/** The text to show when a call stopped because it could not be relayed; undefined for every other error. */
export const relayFailureMessage = (error: unknown): string | undefined => error instanceof CallRelayUnavailableError ? error.message : undefined;

/**
 * STUN is on by default and short-lived TURN from the relay is the automatic fallback (owner, 2026-11-29).
 * "Always relay calls" promises that the contact never sees this device's IP address (K3-803). So with it on, the
 * connection is relay-only, and without a TURN server there is no call: it never falls back to a direct one.
 */
export const callIceConfig = (base: readonly RTCIceServer[], helperOn: boolean, helper: readonly RTCIceServer[], relay: readonly RTCIceServer[],
  alwaysRelay: boolean, policy: RTCIceTransportPolicy = 'all'): { iceServers: RTCIceServer[]; iceTransportPolicy: RTCIceTransportPolicy } => {
  const iceServers = helperOn ? [...base, ...helper, ...relay] : [...base];
  if (alwaysRelay && !hasRelayServer(iceServers)) throw new CallRelayUnavailableError(helperOn);
  return { iceServers, iceTransportPolicy: alwaysRelay ? 'relay' : policy };
};

type CallRelayPreferences = { connectionHelper: boolean; alwaysRelayCalls: boolean };
type CallRelayRuntime = { iceServers: readonly RTCIceServer[]; connectionHelper: readonly RTCIceServer[]; iceTransportPolicy: RTCIceTransportPolicy };
/** Everything one call's connection may use, from the settings at that moment. Throws when the call must be relayed and cannot be. */
export const callConnectionConfig = async (source: { requestCallRelay(): Promise<RTCIceServer[]> }, webrtc: CallRelayRuntime, preferences: CallRelayPreferences,
  onRelay: (available: boolean) => void = () => undefined): Promise<ReturnType<typeof callIceConfig>> => {
  const required = preferences.alwaysRelayCalls;
  const relay = preferences.connectionHelper ? await callRelayForCall(source, required ? CALL_RELAY_REQUIRED_WAIT_MS : CALL_RELAY_WAIT_MS, required) : [];
  onRelay(hasRelayServer(relay));
  return callIceConfig(webrtc.iceServers, preferences.connectionHelper, webrtc.connectionHelper, relay, required, webrtc.iceTransportPolicy);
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
