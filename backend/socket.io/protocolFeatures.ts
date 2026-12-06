/**
 * The peer feature hints a client may advertise, shared by the legacy join (`parseProtocolFeatures`) and the Mux
 * subscribe (`validFeatures`). One set, so the two paths can never disagree: a hint missing from either list rejects
 * every join on that path. K3-308 (ADR 0010): `session-repair-auth-v1` = honours signed session repair requests.
 */
export const SUPPORTED_PROTOCOL_FEATURES: ReadonlySet<string> = new Set([
  'join-introduction-v1', 'room-message-v1', 'room-call-signal-v2', 'session-repair-auth-v1',
]);
