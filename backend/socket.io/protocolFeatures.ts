/**
 * The peer feature hints a client may advertise, shared by the legacy join (`parseProtocolFeatures`) and the Mux
 * subscribe (`validFeatures`). One set, so the two paths can never disagree: a hint missing from either list rejects
 * every join on that path. K3-308 (ADR 0010): `session-repair-auth-v1` = honours signed session repair requests.
 * E5 (ADR 0012): `message-content-v2` = reads kind 5 messages. The relay only passes it on; it never sees a message kind.
 */
export const SUPPORTED_PROTOCOL_FEATURES: ReadonlySet<string> = new Set([
  'join-introduction-v1', 'room-message-v1', 'room-call-signal-v2', 'session-repair-auth-v1',
  'message-content-v2',
]);

/**
 * Hints an older client does not know. Older web clients drop the whole peer feature list (legacy) or the whole
 * peer-subscription event (Mux) when it holds an unknown hint, which would cost them room-message-v1 and calls. So the
 * relay passes such a hint on only to a peer that advertised it itself (a peer that knows it).
 */
const OPT_IN_PEER_FEATURES: ReadonlySet<string> = new Set(['session-repair-auth-v1', 'message-content-v2']);

/** The hints of `features` that may be shown to a recipient that advertised `recipientFeatures`. */
export const peerFeaturesFor = (features: readonly string[], recipientFeatures: readonly string[]): string[] =>
  features.filter((feature) => !OPT_IN_PEER_FEATURES.has(feature) || recipientFeatures.includes(feature));
