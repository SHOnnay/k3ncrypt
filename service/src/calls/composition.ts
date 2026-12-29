import { checkRequired, numberChanged } from '../utils/checkErrors';
import { testDiagnosticsEnabled } from '../utils/testDiagnostics';
import type { CryptoSession, TransportManager } from '../core/contracts';
import { CallAuthorization } from './authorization';
import type { CallEvent, CallIdentityVerifier, CallParticipant, CallProtocolIssue, CallSession, CallSignal, CallSignalKind } from './contracts';
import { MemoryCallRepository } from './repository';
import { CallService } from './service';
import { AuthenticatedCallSignalTransport } from './authenticatedTransport';
import type { ReplayProtectionStore } from './replayProtection';
import { SecureCallSignaling } from './signaling';
import { signalDigest } from './signalBinding';
import { generateUUID } from '../utils/uuid';
import { CALL_SIGNAL_LIFETIME_MS } from './callSecurityPolicy';
import { PENDING_CALL_SIGNAL_WINDOW_MS, PendingSignals } from './pendingSignals';

const TERMINAL_SIGNAL_WAIT_MS = 3_000;
/** A callee's `fail` this long into an unanswered outgoing ring is its ring limit (45 s on Android), not an error. */
const UNANSWERED_RING_FAIL_AFTER_MS = 40_000;
const TERMINAL_EVENTS: readonly CallEvent[] = ['reject', 'cancel', 'end', 'fail', 'expire'];

const callSignalDiagnostic = (category: 'device-trust-rejected' | 'invite-binding-rejected' | 'session-binding-rejected' | 'media-listener-missing' | 'media-listener-missing-held' | 'media-handler-rejected' | 'call-state-transition-rejected'): void => {
  if (testDiagnosticsEnabled()) console.info(`k3ncrypt-call-failure:${category}`);
};

export interface AuthenticatedCallCompositionInput {
  session: CryptoSession;
  transport: TransportManager;
  conversationId: string;
  localIdentityId: string;
  /** Routing participant id; kept separate from the verified identity id. */
  localParticipantId?: string;
  remoteParticipant: CallParticipant;
  identity: CallIdentityVerifier;
  replay?: ReplayProtectionStore;
  deviceTrust: { assertTrusted(): Promise<void> };
  /** Keeps signal proofs ready while a call is active, so signals never wait on a proof request. */
  signalProofs?: { warm(): void; cool(): void };
}
export interface AuthenticatedCallComposition {
  readonly service: CallService;
  readonly signaling: SecureCallSignaling;
  readonly signalTransport: AuthenticatedCallSignalTransport;
  readonly repository: MemoryCallRepository;
  /** Starts a call only after the authenticated identity binding is derived. */
  readonly assertVerifiedContact?: () => Promise<void>;
  readonly invite: (mediaMode?: 'audio' | 'video', options?: { keepRingingIfUndelivered?: boolean }) => Promise<CallSession>;
  /** Re-sends the invitation of an unanswered outgoing call (the contact just joined). False when nothing was sent. */
  readonly reinvite?: (callId: string) => Promise<boolean>;
  readonly accept: (callId: string) => Promise<CallSession>;
  readonly reject: (callId: string) => Promise<CallSession>;
  readonly cancel: (callId: string) => Promise<CallSession>;
  /** Ends an established call with the existing authenticated terminal event. */
  readonly end: (callId: string) => Promise<CallSession | undefined>;
  /** Ends a call locally without attempting unauthenticated terminal signaling. */
  readonly terminateLocally: (callId: string) => Promise<CallSession | undefined>;
  /** True when this outgoing call ended because the contact's phone stopped ringing unanswered (it reports that as `fail`). */
  readonly endedUnanswered?: (callId: string) => boolean;
  readonly onCallUpdate: (listener: (session: CallSession) => void) => () => void;
  readonly onProtocolIssue: (listener: (issue: CallProtocolIssue) => void) => () => void;
  /** Polls only this composition's pinned local contact/device authority while a call is active. */
  readonly watchVerification: (onInvalid: () => void | Promise<void>, intervalMs?: number) => () => void;
  readonly sendMediaSignal: (callId: string, event: 'connect' | 'connected' | 'reconnect', kind: Exclude<CallSignalKind, 'control'>, payload: unknown) => Promise<void>;
  readonly onMediaSignal: (listener: (session: CallSession, signal: CallSignal) => Promise<void>) => () => void;
}

/** Sole composition point for calls: raw transports cannot satisfy this boundary. */
export const createAuthenticatedCallComposition = (input: AuthenticatedCallCompositionInput): AuthenticatedCallComposition => {
  if (!input.session.encrypted || !input.session.ready) throw new Error('Authenticated call session is not ready.');
  if (!input.deviceTrust) throw new Error('Authenticated device trust is unavailable.');
  const signalTransport = new AuthenticatedCallSignalTransport(input.session, input.transport, input.conversationId, input.localIdentityId, input.remoteParticipant, input.identity, input.localParticipantId ?? input.localIdentityId);
  const signaling = new SecureCallSignaling(input.identity, signalTransport, input.replay);
  const repository = new MemoryCallRepository();
  const service = new CallService(repository, new CallAuthorization(input.identity));
  const listeners = new Set<(session: CallSession) => void>();
  const protocolIssueListeners = new Set<(issue: CallProtocolIssue) => void>();
  const mediaListeners = new Set<(session: CallSession, signal: CallSignal) => Promise<void>>();
  /** Calls milestone 2: media signals (offer, candidates) that arrive before the negotiator is attached. */
  const pendingMedia = new PendingSignals<CallSignal>();
  const sequences = new Map<string, number>();
  /** The authenticated invite of each outgoing call, kept only to re-send it unchanged (see reinvite). */
  const outgoing = new Map<string, CallSignal>();
  const endings = new Map<string, Promise<CallSession | undefined>>();
  const expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const compositionStartedAt = Date.now();
  let activeCallId: string | undefined;
  let coolTimer: ReturnType<typeof setTimeout> | undefined;
  const localParticipant: CallParticipant = {
    participantId: input.localParticipantId ?? input.localIdentityId,
    identityId: input.localIdentityId,
    verification: 'verified',
  };
  const assertVerifiedContact = async (): Promise<void> => {
    await input.deviceTrust.assertTrusted();
    for (const participant of [localParticipant, input.remoteParticipant]) {
      if (!await input.identity.isParticipant(input.conversationId, participant.participantId) || await input.identity.getVerification(participant.participantId) !== 'verified') throw checkRequired('Verification required for calls.');
    }
  };
  const sendEvent = async (session: CallSession, event: CallEvent, sequence: number, kind: CallSignalKind = 'control', payload?: unknown, onBuilt?: (signal: CallSignal) => void): Promise<CallSignal> => {
    // Ending a call only reduces access, so it never waits on a trust check.
    if (!TERMINAL_EVENTS.includes(event)) await assertVerifiedContact();
    if (event === 'heartbeat' || event === 'expire') {
      throw new Error('Unsupported call signal event.');
    }
    const now = Date.now();
    const unsigned: Omit<CallSignal, 'payloadDigest'> = {
      callId: session.callId,
      protocolVersion: 2,
      conversationId: session.conversationId,
      sender: localParticipant,
      receiverIdentityId: session.participants.find((item) => item.identityId !== localParticipant.identityId)?.identityId ?? '',
      mediaMode: session.mediaMode,
      nonce: generateUUID(),
      event,
      kind,
      payload,
      sequence,
      timestamp: Date.now(),
      // expiresAt is a per-signal freshness bound. The invite itself still
      // carries the invitation deadline; established calls may outlive it.
      expiresAt: event === 'invite' ? Math.min(session.expiresAt, now + CALL_SIGNAL_LIFETIME_MS) : now + CALL_SIGNAL_LIFETIME_MS,
      identityBinding: session.identityBinding,
    };
    const signal: CallSignal = { ...unsigned, payloadDigest: await signalDigest(unsigned) };
    onBuilt?.(signal);
    await signaling.send(session, signal);
    return signal;
  };
  const unansweredCalls = new Set<string>();
  const rememberUnanswered = (callId: string): void => {
    unansweredCalls.add(callId);
    while (unansweredCalls.size > 32) unansweredCalls.delete(unansweredCalls.values().next().value as string);
  };
  const clearExpiry = (callId: string): void => {
    const timer = expiryTimers.get(callId);
    if (timer) clearTimeout(timer);
    expiryTimers.delete(callId);
  };
  /** A live call nobody listened for yet: an invite held since before unlock is handled before the screen attaches. */
  let unheard: CallSession | undefined;
  const notify = (session: CallSession): void => {
    if (!['inviting', 'ringing', 'accepted', 'connecting'].includes(session.state)) clearExpiry(session.callId);
    else if (session.state === 'accepted') scheduleExpiry(session);
    if (['ended', 'rejected', 'cancelled', 'expired', 'failed'].includes(session.state) && activeCallId === session.callId) activeCallId = undefined;
    if (coolTimer) clearTimeout(coolTimer);
    // Not at once: the end signal that follows this notification still needs a ready proof.
    if (activeCallId) input.signalProofs?.warm(); else coolTimer = setTimeout(() => input.signalProofs?.cool(), TERMINAL_SIGNAL_WAIT_MS + 500);
    unheard = !listeners.size && activeCallId === session.callId ? session : undefined;
    listeners.forEach((listener) => listener(session));
  };
  const scheduleExpiry = (session: CallSession): void => {
    clearExpiry(session.callId);
    const timer = setTimeout(() => {
      void (async () => {
        const current = await service.get(session.callId);
        if (!current || !['inviting', 'ringing', 'accepted', 'connecting'].includes(current.state)) return;
        try {
          const expired = await service.event(session.callId, 'expire');
          notify(expired);
        } catch {
          // A concurrent accept/cancel may win the terminal transition.
        } finally {
          clearExpiry(session.callId);
        }
      })();
    }, Math.max(0, session.expiresAt - Date.now() + 1));
    // Browser timers return a number; Node timers expose unref(). Avoid keeping
    // test runners or short-lived service processes alive for an unanswered call.
    (timer as unknown as { unref?: () => void }).unref?.();
    expiryTimers.set(session.callId, timer);
  };
  const sendCompetingResponse = async (signal: CallSignal, event: 'reject' | 'cancel'): Promise<void> => {
    const session: CallSession = {
      callId: signal.callId,
      conversationId: signal.conversationId,
      participants: [localParticipant, input.remoteParticipant],
      protocolVersion: 2,
      mediaMode: signal.mediaMode,
      identityBinding: signal.identityBinding,
      state: 'ringing',
      createdAt: signal.timestamp,
      updatedAt: Date.now(),
      expiresAt: signal.expiresAt,
    };
    await sendEvent(session, event, signal.sequence + 1);
  };
  const unsubscribeSignals = signaling.onSignal(async (signal) => {
    if (!TERMINAL_EVENTS.includes(signal.event)) {
      try { await assertVerifiedContact(); } catch { callSignalDiagnostic('device-trust-rejected'); throw new Error('Call device trust rejected.'); }
    }
    const existing = await repository.get(signal.callId);
    if (!existing) {
      if (signal.event !== 'invite' || signal.kind !== 'control' || signal.receiverIdentityId !== localParticipant.identityId || signal.mediaMode !== 'audio' && signal.mediaMode !== 'video' || signal.identityBinding !== await input.identity.identityBinding(input.conversationId, [localParticipant, input.remoteParticipant])) return;
      // Call state is intentionally process-local. Do not turn an invitation
      // created before this composition existed into a fresh ringing call.
      // Calls milestone 2: an invite held while this composition was being installed is replayed, so allow the
      // holding window (which also absorbs a few seconds of clock difference); an expired invite never rings.
      if (signal.timestamp < compositionStartedAt - PENDING_CALL_SIGNAL_WINDOW_MS || signal.expiresAt <= Date.now()) return;
      if (activeCallId && activeCallId !== signal.callId) {
        const active = await service.get(activeCallId);
        const simultaneousOutgoing = active?.state === 'inviting';
        if (simultaneousOutgoing && active.callId > signal.callId) {
          await service.event(active.callId, 'cancel').then(notify);
          const sequence = (sequences.get(active.callId) ?? 1) + 1;
          sequences.set(active.callId, sequence);
          try { await sendEvent(active, 'cancel', sequence); } catch { /* the remote may not have seen this competing attempt */ }
        } else {
          try { await sendCompetingResponse(signal, 'reject'); } catch { /* busy/collision response is best effort */ }
          return;
        }
      }
      const incoming: CallSession = {
        callId: signal.callId,
        protocolVersion: 2,
        conversationId: signal.conversationId,
        participants: [localParticipant, input.remoteParticipant],
        mediaMode: signal.mediaMode,
        identityBinding: signal.identityBinding,
        state: 'inviting',
        createdAt: signal.timestamp,
        updatedAt: signal.timestamp,
        expiresAt: signal.expiresAt,
      };
      const received = await service.receiveInvite(incoming);
      activeCallId = signal.callId;
      scheduleExpiry(received);
      notify(received);
      return;
    }
    if (signal.event === 'invite') {
      // A repeated INVITE can never overwrite a call that already advanced or
      // resurrect a terminal call with the same ID.
      if (activeCallId !== signal.callId && ['ended', 'rejected', 'cancelled', 'expired', 'failed'].includes(existing.state)) {
        try { await sendCompetingResponse(signal, 'reject'); } catch { /* stale attempt */ }
      }
      return;
    }
    if (signal.conversationId !== existing.conversationId || signal.identityBinding !== existing.identityBinding || signal.receiverIdentityId !== localParticipant.identityId || signal.mediaMode !== existing.mediaMode) { callSignalDiagnostic('session-binding-rejected'); throw new Error('Call signal binding rejected.'); }
    if (signal.kind && signal.kind !== 'control') {
      if (!['accepted', 'connecting', 'connected', 'reconnecting'].includes(existing.state)) return;
      if (mediaListeners.size === 0) { callSignalDiagnostic('media-listener-missing-held'); pendingMedia.hold(signal); return; }
      try { for (const listener of mediaListeners) await listener(existing, signal); } catch { callSignalDiagnostic('media-handler-rejected'); throw new Error('Call media handler rejected.'); }
      return;
    }
    // A phone stops ringing after at most 45 s and then sends `fail`. Late in the ring that means nobody answered: the
    // call still ends as failed, but it is remembered so the caller can say "No answer". Nothing is sent.
    if (signal.event === 'fail' && existing.state === 'inviting' && Date.now() - existing.createdAt >= UNANSWERED_RING_FAIL_AFTER_MS) rememberUnanswered(signal.callId);
    let updated: CallSession;
    try { updated = await service.event(signal.callId, signal.event); } catch { callSignalDiagnostic('call-state-transition-rejected'); throw new Error('Call state transition rejected.'); }
    notify(updated);
  });
  /**
   * `keepRingingIfUndelivered`: the relay refused the invite because the contact is not in the room right now (asleep or
   * locked phone). The call stays ringing until its normal expiry so `reinvite` can deliver the same invitation when they
   * join. Trust checks still run first; only the transport failure is tolerated.
   */
  const invite = async (mediaMode: 'audio' | 'video' = 'audio', options: { keepRingingIfUndelivered?: boolean } = {}): Promise<CallSession> => {
    await assertVerifiedContact();
    if (activeCallId) throw new Error('Call already active or ringing.');
    const participants: readonly [CallParticipant, CallParticipant] = [
      localParticipant,
      input.remoteParticipant,
    ];
    const binding = await input.identity.identityBinding(input.conversationId, participants);
    const session = await service.invite(input.conversationId, participants, binding, mediaMode);
    activeCallId = session.callId;
    sequences.set(session.callId, 1);
    scheduleExpiry(session);
    notify(session);
    let built: CallSignal | undefined;
    try { await sendEvent(session, 'invite', 1, 'control', undefined, (signal) => { built = signal; }); outgoing.set(session.callId, built!); }
    catch (error) {
      if (options.keepRingingIfUndelivered && built) { outgoing.set(session.callId, built); return session; }
      try { const current = await service.get(session.callId); if (current && ['inviting', 'ringing'].includes(current.state)) notify(await service.event(session.callId, 'fail')); } catch { /* preserve original send failure */ }
      throw error;
    }
    return session;
  };
  /**
   * The contact (re)joined the room while this outgoing call is still unanswered: their phone may have been asleep or
   * locked when the first invite went out, and the relay keeps no call signals. Sends the identical, already
   * authenticated invitation again (same nonce and expiry, freshly encrypted). A receiver that already has it rejects
   * it as a replay; nothing new is created or extended. Returns whether it was sent.
   */
  const reinvite = async (callId: string): Promise<boolean> => {
    const session = await service.get(callId);
    const original = outgoing.get(callId);
    if (!session || !original || activeCallId !== callId || !['inviting', 'ringing'].includes(session.state) || original.expiresAt <= Date.now()) return false;
    await assertVerifiedContact();
    await signalTransport.send(original);
    return true;
  };
  const respond = async (callId: string, event: 'accept' | 'reject' | 'cancel'): Promise<CallSession> => {
    await assertVerifiedContact();
    const session = await service.event(callId, event);
    const sequence = (sequences.get(callId) ?? 0) + 1;
    sequences.set(callId, sequence);
    // Commit the local terminal state before waiting for a best-effort remote
    // cancellation delivery. A stalled relay must not leave the UI ringing.
    if (event === 'cancel') notify(session);
    try { await sendEvent(session, event, sequence); }
    catch (error) {
      if (event === 'accept') {
        try { notify(await service.event(callId, 'fail')); } catch { /* expiry or a remote terminal event already won */ }
      }
      throw error;
    }
    if (event !== 'cancel') notify(session);
    return session;
  };
  const end = (callId: string): Promise<CallSession | undefined> => {
    const ongoing = endings.get(callId);
    if (ongoing) return ongoing;
    const ending = (async (): Promise<CallSession | undefined> => {
      const current = await service.get(callId);
      if (!current || ['ended', 'rejected', 'cancelled', 'expired', 'failed'].includes(current.state)) return current;
      const event: 'end' | 'cancel' = ['connected', 'reconnecting'].includes(current.state) ? 'end' : 'cancel';
      const updated = await service.event(callId, event);
      const sequence = (sequences.get(callId) ?? 0) + 1;
      sequences.set(callId, sequence);
      // Update local state immediately, but keep the authenticated call context
      // alive until the existing terminal signal has been attempted.
      notify(updated);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          sendEvent(current, event, sequence),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, TERMINAL_SIGNAL_WAIT_MS); }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      return updated;
    })();
    endings.set(callId, ending);
    void ending.finally(() => { if (endings.get(callId) === ending) endings.delete(callId); }).catch(() => undefined);
    return ending;
  };
  const terminateLocally = async (callId: string): Promise<CallSession | undefined> => {
    const current = await service.get(callId);
    if (!current || ['ended', 'rejected', 'cancelled', 'expired', 'failed'].includes(current.state)) return current;
    try {
      const failed = await service.event(callId, 'fail');
      notify(failed);
      return failed;
    } catch { return service.get(callId); }
  };
  const onCallUpdate = (listener: (session: CallSession) => void): (() => void) => {
    listeners.add(listener);
    const missed = unheard;
    // After the caller has its unsubscribe function; not when a newer update came first.
    if (missed) queueMicrotask(() => { if (unheard === missed && listeners.has(listener)) { unheard = undefined; listener(missed); } });
    return () => listeners.delete(listener);
  };
  const onProtocolIssue = (listener: (issue: CallProtocolIssue) => void): (() => void) => { protocolIssueListeners.add(listener); return () => protocolIssueListeners.delete(listener); };
  const watchVerification = (onInvalid: () => void | Promise<void>, intervalMs = 500): (() => void) => {
    let active = true;
    let checking = false;
    let notified = false;
    const check = async (): Promise<void> => {
      if (!active || checking || notified) return;
      checking = true;
      try {
        // M3i: this device's own trust is re-checked too, not only the contact.
        await input.deviceTrust.assertTrusted();
        if (!await input.identity.isParticipant(input.conversationId, input.remoteParticipant.participantId) || await input.identity.getVerification(input.remoteParticipant.participantId) !== 'verified') throw numberChanged('Contact verification changed.');
      }
      catch {
        if (active && !notified) {
          notified = true;
          try { await onInvalid(); } catch { /* a failed cleanup is handled by the call owner */ }
        }
      } finally { checking = false; }
    };
    const timer = setInterval(() => { void check(); }, Math.max(100, Math.min(intervalMs, 10_000)));
    void check();
    return () => { active = false; clearInterval(timer); };
  };
  signalTransport.onProtocolIssue((issue) => protocolIssueListeners.forEach((listener) => listener(issue)));
  const sendMediaSignal = async (callId: string, event: 'connect' | 'connected' | 'reconnect', kind: Exclude<CallSignalKind, 'control'>, payload: unknown): Promise<void> => {
    await assertVerifiedContact();
    const session = await repository.get(callId); if (!session || !['accepted', 'connecting', 'connected', 'reconnecting'].includes(session.state)) throw new Error('Call is not negotiating or established.');
    const sequence = (sequences.get(callId) ?? 1) + 1; sequences.set(callId, sequence);
    await sendEvent(session, event, sequence, kind, payload);
  };
  const onMediaSignal = (listener: (session: CallSession, signal: CallSignal) => Promise<void>): (() => void) => {
    mediaListeners.add(listener);
    void pendingMedia.drain(async (signal) => {
      const current = await repository.get(signal.callId);
      if (current && mediaListeners.has(listener) && ['accepted', 'connecting', 'connected', 'reconnecting'].includes(current.state)) await listener(current, signal);
    });
    return () => mediaListeners.delete(listener);
  };
  // Keep the transport listener alive for the lifetime of the composition.
  void unsubscribeSignals;
  return Object.freeze({ assertVerifiedContact, service, signaling, signalTransport, repository, invite, reinvite, accept: (id: string) => respond(id, 'accept'), reject: (id: string) => respond(id, 'reject'), cancel: (id: string) => respond(id, 'cancel'), end, terminateLocally, endedUnanswered: (id: string) => unansweredCalls.has(id), onCallUpdate, onProtocolIssue, watchVerification, sendMediaSignal, onMediaSignal });
};
