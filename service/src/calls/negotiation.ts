import { testDiagnosticsEnabled } from '../utils/testDiagnostics';
import type { AuthenticatedCallComposition } from './composition';
import type { CallSession, CallSignal } from './contracts';
import { CallMediaController, type CaptureKind } from './media';
import type { CallMediaConnection, CallMediaState, CallTransport, WebRtcConfigProvider } from './webrtc';
import { traceIceTiming } from './iceTiming';

type Description = { type: 'offer' | 'answer'; sdp: string };
type Candidate = { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null; usernameFragment?: string };
export type CallMediaUpdate = { callId: string; local?: MediaStream; remote?: MediaStream; state?: import('./webrtc').CallMediaState; mediaFailure?: 'microphone-unavailable' | 'camera-unavailable' };
const description = (value: unknown, type: Description['type']): value is Description => !!value && typeof value === 'object' && (value as Description).type === type && typeof (value as Description).sdp === 'string' && (value as Description).sdp.length > 0 && (value as Description).sdp.length <= 65_536;
const candidate = (value: unknown): value is Candidate => !!value && typeof value === 'object' && typeof (value as Candidate).candidate === 'string' && (value as Candidate).candidate.length > 0 && (value as Candidate).candidate.length <= 8_192;
const iceCandidateType = (value: string): 'host' | 'srflx' | 'relay' | 'prflx' | 'unknown' => {
  const type = value.match(/\btyp\s+(host|srflx|relay|prflx)\b/)?.[1];
  return type === 'host' || type === 'srflx' || type === 'relay' || type === 'prflx' ? type : 'unknown';
};
const iceStageDiagnostic = (stage: string): void => {
  if (!testDiagnosticsEnabled() || typeof document === 'undefined') return;
  const root = document.documentElement;
  const prior = root.dataset.k3ncryptIceTrace?.split(',').filter(Boolean) ?? [];
  if (prior.length < 160) prior.push(stage);
  root.dataset.k3ncryptIceTrace = prior.join(',');
  console.info(`k3ncrypt-call-ice:${stage}`);
};
const callNegotiationDiagnostic = (category: 'offer-payload-invalid' | 'peer-missing-for-offer' | 'offer-applied' | 'answer-sent' | 'answer-payload-invalid' | 'peer-missing-for-answer' | 'answer-applied' | 'candidate-payload-invalid' | 'candidate-peer-missing' | 'candidate-add-failed'): void => {
  if (testDiagnosticsEnabled()) console.info(`k3ncrypt-call-negotiation:${category}`);
};
const callStabilityDiagnostic = (stage: 'failure-handler-entered' | 'cleanup-trigger', reason: 'peer-failed' | 'local-end' | 'negotiator-dispose'): void => {
  if (!testDiagnosticsEnabled()) return;
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    const prior = root.dataset.k3ncryptCallStabilityTrace?.split(',').filter(Boolean) ?? [];
    if (prior.length < 80) prior.push(`${stage}:${reason}`);
    root.dataset.k3ncryptCallStabilityTrace = prior.join(',');
  }
  console.info(`k3ncrypt-call-stability:${stage}`, { reason });
};

/**
 * K3-108: how long an ICE failure is held back while the call has never connected. The browser reports `failed` as soon
 * as every candidate it has so far failed. With relay-only that takes milliseconds: TURN refuses the peer's private
 * address, and the peer's relay candidate is still on its way. A late candidate restarts the checks on the same
 * connection. Counted from the first failure and never extended; it fits inside CALL_SETUP_AFTER_ACCEPT_MS.
 */
const LATE_CANDIDATE_GRACE_MS = 10_000;

/** Browser media adapter: authenticated signaling enters here only after call composition validation. */
export class ProductionCallNegotiator {
  private readonly connections = new Map<string, CallMediaConnection>();
  private readonly queued = new Map<string, Candidate[]>();
  private readonly remoteDescriptionReady = new Set<string>();
  private readonly unsubscribe: () => void;
  private readonly localStreams = new Map<string, MediaStream>();
  private readonly remoteStreams = new Map<string, MediaStream>();
  private readonly firstRemoteCandidateTimed = new Set<string>();
  private readonly ending = new Map<string, Promise<void>>();
  private readonly listenerCleanup = new Map<string, Array<() => void>>();
  private readonly reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly restartAttempted = new Set<string>();
  private readonly everConnected = new Set<string>();
  /** K3-108: one window per call, from its first early failure. `timer` is unset once the window has passed. */
  private readonly failureGrace = new Map<string, { failed: boolean; timer?: ReturnType<typeof setTimeout> }>();
  private readonly pendingOffers = new Set<string>();
  private readonly preparing = new Map<string, Promise<void>>();
  private readonly generations = new Map<string, number>();
  private readonly cleanups = new Map<string, Promise<void>>();
  private readonly mediaListeners = new Set<(value: CallMediaUpdate) => void>();
  constructor(private readonly calls: AuthenticatedCallComposition, private readonly transport: CallTransport, private readonly config: WebRtcConfigProvider, private readonly media = new CallMediaController()) {
    this.unsubscribe = calls.onMediaSignal((session, signal) => this.receive(session, signal));
  }
  async requestMedia(kind: CaptureKind): Promise<MediaStream> {
    await this.calls.assertVerifiedContact?.();
    const stream = await this.media.request(kind);
    try { await this.calls.assertVerifiedContact?.(); return stream; }
    catch (error) { this.media.release(); throw error; }
  }
  // K3-203: the caller pressed Call, so its media, connection and TURN may be prepared while the other phone rings;
  // the offer itself is still created only after the accept.
  async prepareOutgoing(session: CallSession, kind: CaptureKind = session.mediaMode === 'video' ? 'camera' : 'microphone'): Promise<void> { await this.prepare(session, kind, ['inviting', 'accepted', 'connecting']); }
  async acceptIncoming(session: CallSession, kind: CaptureKind = session.mediaMode === 'video' ? 'camera' : 'microphone'): Promise<void> { await this.prepare(session, kind, ['ringing']); }
  getStreams(callId: string): { local?: MediaStream; remote?: MediaStream } { return { local: this.localStreams.get(callId), remote: this.remoteStreams.get(callId) }; }
  onMediaUpdate(listener: (value: CallMediaUpdate) => void): () => void { this.mediaListeners.add(listener); return () => this.mediaListeners.delete(listener); }
  setMicrophoneEnabled(enabled: boolean): void { this.media.setMicrophoneEnabled(enabled); }
  async setCameraEnabled(callId: string, enabled: boolean): Promise<boolean> {
    const connection = this.connections.get(callId);
    if (!connection?.replaceLocalTrack || !this.localStreams.has(callId)) return false;
    if (!enabled) {
      await connection.replaceLocalTrack('video', null);
      await this.media.setCameraEnabled(false);
    } else {
      const track = await this.media.setCameraEnabled(true);
      if (!track) return false;
      try { await connection.replaceLocalTrack('video', track); }
      catch (error) { await this.media.setCameraEnabled(false); throw error; }
    }
    const local = this.media.activeStream;
    if (local) { this.localStreams.set(callId, local); this.mediaListeners.forEach((listener) => listener({ callId, local, remote: this.remoteStreams.get(callId) })); }
    return true;
  }
  releaseUnboundMedia(): void { this.media.release(); }
  async switchCamera(): Promise<boolean> { return this.media.switchCamera(); }
  async beginOffer(callId: string, restart = false): Promise<void> {
    let session = await this.require(callId); let connection = this.connections.get(callId);
    // Calls milestone 2: an offer can be requested while media preparation (permission prompt, capture) is
    // still running. Wait for it instead of failing the call with "not prepared".
    const inFlight = connection ? undefined : this.preparing.get(callId);
    if (inFlight) { await inFlight.catch(() => undefined); session = await this.require(callId); connection = this.connections.get(callId); }
    if (!connection) {
      if (session.state === 'accepted') { this.pendingOffers.add(callId); return; }
      throw new Error('Call media is not prepared.');
    }
    if (session.state === 'accepted') await this.calls.service.event(callId, 'connect');
    else if (restart && session.state === 'connected') { await this.calls.service.event(callId, 'reconnect'); await this.calls.service.event(callId, 'connect'); }
    else if (session.state === 'reconnecting') await this.calls.service.event(callId, 'connect');
    const offer = await connection.createOffer(restart);
    if (!description(offer, 'offer')) throw new Error('WebRTC offer rejected.');
    await this.calls.sendMediaSignal(callId, restart ? 'reconnect' : 'connect', 'offer', offer);
  }
  async terminateLocally(callId: string): Promise<void> {
    callStabilityDiagnostic('cleanup-trigger', 'local-end');
    await this.cleanup(callId);
  }
  async end(callId: string): Promise<void> {
    const ongoing = this.ending.get(callId);
    if (ongoing) return ongoing;
    // Register before invoking composition.end(): its local state notification
    // can synchronously re-enter this method through ChatContext.
    const ending = Promise.resolve().then(async () => {
      try {
        await this.calls.end(callId);
      } finally {
        callStabilityDiagnostic('cleanup-trigger', 'local-end');
        await this.cleanup(callId);
      }
    });
    this.ending.set(callId, ending);
    void ending.finally(() => { if (this.ending.get(callId) === ending) this.ending.delete(callId); }).catch(() => undefined);
    return ending;
  }
  dispose(): void { this.unsubscribe(); this.media.release(); for (const id of this.connections.keys()) { callStabilityDiagnostic('cleanup-trigger', 'negotiator-dispose'); void this.cleanup(id); } }
  private async receive(session: CallSession, signal: CallSignal): Promise<void> {
    const connection = this.connections.get(session.callId);
    if (signal.kind === 'offer') {
      if (!description(signal.payload, 'offer')) { callNegotiationDiagnostic('offer-payload-invalid'); throw new Error('WebRTC offer rejected.'); }
      if (!connection) { callNegotiationDiagnostic('peer-missing-for-offer'); throw new Error('WebRTC offer rejected.'); }
      if (session.state === 'accepted' || session.state === 'reconnecting') await this.calls.service.event(session.callId, 'connect');
      this.remoteDescriptionReady.delete(session.callId);
      const answer = await connection.acceptOffer(signal.payload);
      this.remoteDescriptionReady.add(session.callId);
      callNegotiationDiagnostic('offer-applied');
      if (!description(answer, 'answer')) throw new Error('WebRTC answer rejected.');
      await this.flush(session.callId, connection);
      await this.calls.sendMediaSignal(session.callId, 'connected', 'answer', answer);
      callNegotiationDiagnostic('answer-sent');
      return;
    }
    if (signal.kind === 'answer') {
      if (!description(signal.payload, 'answer')) { callNegotiationDiagnostic('answer-payload-invalid'); throw new Error('WebRTC answer rejected.'); }
      if (!connection) { callNegotiationDiagnostic('peer-missing-for-answer'); throw new Error('WebRTC answer rejected.'); }
      this.remoteDescriptionReady.delete(session.callId);
      await connection.acceptAnswer(signal.payload);
      this.remoteDescriptionReady.add(session.callId);
      callNegotiationDiagnostic('answer-applied'); await this.flush(session.callId, connection);
      // Applying an SDP answer is not proof that ICE/media connectivity exists.
      return;
    }
    if (!candidate(signal.payload)) { callNegotiationDiagnostic('candidate-payload-invalid'); throw new Error('WebRTC candidate rejected.'); }
    if (!this.firstRemoteCandidateTimed.has(session.callId)) {
      this.firstRemoteCandidateTimed.add(session.callId);
      traceIceTiming('first-remote-candidate-received');
    }
    iceStageDiagnostic(`ice-remote-candidate-${iceCandidateType(signal.payload.candidate)}-received`);
    if (!connection || !this.remoteDescriptionReady.has(session.callId)) {
      if (!connection) callNegotiationDiagnostic('candidate-peer-missing');
      const list = this.queued.get(session.callId) ?? [];
      list.push(signal.payload);
      this.queued.set(session.callId, list);
      return;
    }
    try { await connection.addIceCandidate(signal.payload); } catch { callNegotiationDiagnostic('candidate-add-failed'); throw new Error('WebRTC candidate rejected.'); }
  }
  private async prepare(session: CallSession, kind: CaptureKind, allowedStates: readonly CallSession['state'][]): Promise<void> {
    const current = this.preparing.get(session.callId);
    if (current) return current;
    const preparation = this.prepareOnce(session, kind, allowedStates);
    this.preparing.set(session.callId, preparation);
    try { await preparation; }
    finally { if (this.preparing.get(session.callId) === preparation) this.preparing.delete(session.callId); }
  }
  private async prepareOnce(session: CallSession, kind: CaptureKind, allowedStates: readonly CallSession['state'][]): Promise<void> {
    await this.calls.assertVerifiedContact?.();
    await Promise.all([...this.ending.values()].map((ending) => ending.catch(() => undefined)));
    await Promise.all([...this.cleanups.values()].map((cleanup) => cleanup.catch(() => undefined)));
    const latest = await this.calls.service.get(session.callId);
    if (!latest || !allowedStates.includes(latest.state) || latest.expiresAt <= Date.now()) throw new Error('Call media cannot start before the required call state.');
    if (this.connections.has(session.callId)) return;
    const generation = (this.generations.get(session.callId) ?? 0) + 1;
    this.generations.set(session.callId, generation);
    const connection = await this.transport.connect(session, await this.config(session));
    try {
      if (this.generations.get(session.callId) !== generation) { await connection.close(); return; }
      const stream = await this.requestMedia(kind);
      if (this.generations.get(session.callId) !== generation) { await connection.close(); return; }
      (connection as CallMediaConnection & { addStream?: (value: MediaStream) => void }).addStream?.(stream);
      const cleanups = this.listenerCleanup.get(session.callId) ?? [];
      cleanups.push(connection.onIceCandidate((value) => {
        if (this.connections.get(session.callId) !== connection) return;
        if (!candidate(value)) return;
        void this.calls.sendMediaSignal(session.callId, 'connected', 'ice-candidate', value)
          .then(() => iceStageDiagnostic(`ice-local-candidate-${iceCandidateType(value.candidate)}-relay-acknowledged`))
          .catch(() => iceStageDiagnostic(`ice-local-candidate-${iceCandidateType(value.candidate)}-relay-failed`));
      }));
      const local = this.media.activeStream;
      if (local) this.localStreams.set(session.callId, local);
      if (connection.onRemoteStream) cleanups.push(connection.onRemoteStream((remote) => { if (this.connections.get(session.callId) !== connection) return; this.remoteStreams.set(session.callId, remote); this.mediaListeners.forEach((listener) => listener({ callId: session.callId, local, remote })); }));
      cleanups.push(connection.onStateChange((state) => {
        if (this.connections.get(session.callId) !== connection) return;
        const report = (): void => this.mediaListeners.forEach((listener) => listener({ callId: session.callId, local, remote: this.remoteStreams.get(session.callId), state }));
        if (this.holdEarlyFailure(session.callId, state, () => { report(); void this.fail(session.callId); })) return;
        report();
        if (state === 'reconnecting') {
          const localParticipant = session.participants[0]?.participantId;
          const remoteParticipant = session.participants[1]?.participantId;
          const ownsRestart = !!localParticipant && !!remoteParticipant && localParticipant < remoteParticipant;
          if (ownsRestart && !this.restartAttempted.has(session.callId)) {
            this.restartAttempted.add(session.callId);
            void this.beginOffer(session.callId, true).catch(() => this.fail(session.callId));
          }
          if (!this.reconnectTimers.has(session.callId)) {
            const timer = setTimeout(() => { void this.fail(session.callId); }, 30_000);
            this.reconnectTimers.set(session.callId, timer);
          }
        }
        if (state === 'failed') void this.fail(session.callId);
        if (state === 'connected') { const timer = this.reconnectTimers.get(session.callId); if (timer) clearTimeout(timer); this.reconnectTimers.delete(session.callId); void this.connected(session.callId); }
      }));
      this.listenerCleanup.set(session.callId, cleanups);
      this.connections.set(session.callId, connection);
      cleanups.push(this.media.onTrackEnded((kind) => {
        if (this.connections.get(session.callId) !== connection) return;
        if (kind === 'audio') {
          this.mediaListeners.forEach((listener) => listener({ callId: session.callId, local: this.localStreams.get(session.callId), remote: this.remoteStreams.get(session.callId), mediaFailure: 'microphone-unavailable' }));
          void this.fail(session.callId);
        } else {
          void connection.replaceLocalTrack?.('video', null).catch(() => undefined).then(() => {
            if (this.connections.get(session.callId) !== connection) return;
            const local = this.localStreams.get(session.callId);
            this.mediaListeners.forEach((listener) => listener({ callId: session.callId, local, remote: this.remoteStreams.get(session.callId), mediaFailure: 'camera-unavailable' }));
          });
        }
      }));
      if (this.pendingOffers.delete(session.callId)) void this.beginOffer(session.callId).catch(() => this.fail(session.callId));
    } catch (error) { await connection.close().catch(() => undefined); this.media.release(); throw error; }
  }
  /**
   * True when `state` is a failure that late remote candidates may still repair. Only before the first connection, and
   * only once the remote description is applied (without it no candidate can help). The connection and its ICE policy
   * are never replaced, so relay-only stays relay-only.
   */
  private holdEarlyFailure(callId: string, state: CallMediaState, giveUp: () => void): boolean {
    const grace = this.failureGrace.get(callId);
    if (state === 'connected') { this.everConnected.add(callId); this.clearFailureGrace(callId); return false; }
    if (state !== 'failed') { if (grace) grace.failed = false; return false; }
    if (this.everConnected.has(callId) || !this.remoteDescriptionReady.has(callId)) return false;
    if (grace) { grace.failed = true; return grace.timer !== undefined; }
    const started: { failed: boolean; timer?: ReturnType<typeof setTimeout> } = { failed: true };
    // A check still running at the deadline may finish; if it fails, that failure is no longer held back.
    started.timer = setTimeout(() => { started.timer = undefined; if (started.failed) giveUp(); }, LATE_CANDIDATE_GRACE_MS);
    this.failureGrace.set(callId, started);
    return true;
  }
  private clearFailureGrace(callId: string): void { const timer = this.failureGrace.get(callId)?.timer; if (timer) clearTimeout(timer); this.failureGrace.delete(callId); }
  private async connected(callId: string): Promise<void> { const session = await this.require(callId); if (session.state === 'connecting') await this.calls.service.event(callId, 'connected'); }
  private async fail(callId: string): Promise<void> { callStabilityDiagnostic('failure-handler-entered', 'peer-failed'); const session = await this.calls.service.get(callId); // Through the composition: it must learn the call is over, or it stays busy and rejects the next call.
    if (session && !['ended', 'failed', 'cancelled', 'rejected', 'expired'].includes(session.state)) await this.calls.terminateLocally(callId); callStabilityDiagnostic('cleanup-trigger', 'peer-failed'); await this.cleanup(callId); }
  private async cleanup(callId: string): Promise<void> {
    const existing = this.cleanups.get(callId);
    if (existing) return existing;
    const cleaning = this.cleanupOnce(callId);
    this.cleanups.set(callId, cleaning);
    try { await cleaning; }
    finally { if (this.cleanups.get(callId) === cleaning) this.cleanups.delete(callId); }
  }
  private async cleanupOnce(callId: string): Promise<void> { this.generations.set(callId, (this.generations.get(callId) ?? 0) + 1); const connection = this.connections.get(callId); this.connections.delete(callId); this.pendingOffers.delete(callId); this.restartAttempted.delete(callId); this.everConnected.delete(callId); this.clearFailureGrace(callId); this.queued.delete(callId); this.remoteDescriptionReady.delete(callId); this.firstRemoteCandidateTimed.delete(callId); const timer = this.reconnectTimers.get(callId); if (timer) clearTimeout(timer); this.reconnectTimers.delete(callId); this.listenerCleanup.get(callId)?.forEach((cleanup) => cleanup()); this.listenerCleanup.delete(callId); await connection?.close(); this.localStreams.delete(callId); this.remoteStreams.delete(callId); this.media.release(); this.mediaListeners.forEach((listener) => listener({ callId })); }
  private async flush(callId: string, connection: CallMediaConnection): Promise<void> { const list = this.queued.get(callId) ?? []; this.queued.delete(callId); for (const item of list) await connection.addIceCandidate(item); }
  private async require(callId: string): Promise<CallSession> { const session = await this.calls.service.get(callId); if (!session || (session.expiresAt <= Date.now() && ['idle', 'inviting', 'ringing', 'accepted', 'connecting'].includes(session.state))) throw new Error('Call has expired.'); return session; }
}
