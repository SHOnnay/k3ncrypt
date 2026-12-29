/**
 * K3-308 (ADR 0010 Amendment A, owner 2026-12-07): the writer guard for the kind 4 session-start frame.
 *
 * A reader from before release N cannot read kind 4: the web reader held it as retryable, which blocks every later
 * message in the chat. So a writer (release N+1) sends kind 4 only to a peer device that advertised
 * `session-repair-auth-v1` on this connection; otherwise it keeps today's behaviour (no content-free first message;
 * the next real message starts the session). The relay passes this hint on only to a client that advertised it
 * itself, and an offline peer shows no features, so the guard fails closed.
 */
export const SESSION_REPAIR_AUTH_FEATURE = 'session-repair-auth-v1';

export const mayWriteSessionStart = (peerSupportsFeature: ((feature: string) => boolean) | undefined): boolean => {
    if (!peerSupportsFeature) return false;
    try { return peerSupportsFeature(SESSION_REPAIR_AUTH_FEATURE) === true; } catch { return false; }
};

/**
 * The hints this client advertises on join (legacy) and subscribe (Mux). `session-repair-auth-v1` only while honouring
 * is on: the hint promises it, and a relay from before K3-308 rejects a join holding a hint it does not know.
 */
export const advertisedRelayFeatures = (base: readonly string[], honourRequests: boolean): string[] =>
    honourRequests ? [...base, SESSION_REPAIR_AUTH_FEATURE] : [...base];
