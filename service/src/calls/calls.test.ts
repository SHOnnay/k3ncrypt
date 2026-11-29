import { initialCallPermissions, transitionPermission } from './permissions';
import { transitionCall } from './stateMachine';
import { CALL_SETUP_AFTER_ACCEPT_MS } from './callSecurityPolicy';
import type { CallSession } from './contracts';
import { CallAuthorization } from './authorization';
import { CallService } from './service';
import { MemoryCallRepository } from './repository';
const session = (state: CallSession['state'] = 'idle'): CallSession => ({ callId: 'call-1', conversationId: '11111111-1111-4111-8111-111111111111', participants: [{ participantId: 'a', identityId: 'ia', verification: 'verified' }, { participantId: 'b', identityId: 'ib', verification: 'verified' }], mediaMode: 'audio', protocolVersion: 2, state, createdAt: 0, updatedAt: 0, expiresAt: 60_000, identityBinding: 'binding' });
describe('call foundation state and permissions', () => {
  it('accepts the valid non-media lifecycle and ends permanently', () => { let current = transitionCall(session(), 'invite', 1); current = transitionCall(current, 'invite', 2); current = transitionCall(current, 'accept', 3); current = transitionCall(current, 'connect', 4); current = transitionCall(current, 'connected', 5); current = transitionCall(current, 'end', 6); expect(current.state).toBe('ended'); expect(() => transitionCall(current, 'invite', 7)).toThrow(); });
  it('rejects invalid, expired and duplicate terminal transitions', () => { expect(() => transitionCall(session(), 'accept')).toThrow(); expect(() => transitionCall(session('ringing'), 'accept', 61_000)).toThrow('expired'); expect(() => transitionCall(session('rejected'), 'reject')).toThrow(); });
  it('expires calls that have not established, while established calls can outlive the invite deadline', () => {
    const connecting = { ...session('connecting'), updatedAt: 59_000 };
    expect(() => transitionCall(connecting, 'connected', 60_000)).toThrow('expired');
    const established = { ...session('connected'), updatedAt: 59_000 };
    expect(transitionCall(established, 'end', 120_000).state).toBe('ended');
    expect(transitionCall(established, 'heartbeat', 120_000).state).toBe('connected');
  });
  it('gives a call answered late in the ring its own setup window, still bounded', () => {
    // 2026-11-27: a woken phone answered ~45 s into the 60 s invite; setup then ran past the invite deadline.
    const accepted = transitionCall(session('ringing'), 'accept', 59_000);
    expect(accepted.expiresAt).toBe(59_000 + CALL_SETUP_AFTER_ACCEPT_MS);
    const connecting = transitionCall(accepted, 'connect', 61_000);
    expect(transitionCall(connecting, 'connected', 70_000).state).toBe('connected');
    expect(() => transitionCall(connecting, 'connected', 59_000 + CALL_SETUP_AFTER_ACCEPT_MS)).toThrow('expired');
    expect(transitionCall(connecting, 'expire', 59_000 + CALL_SETUP_AFTER_ACCEPT_MS).state).toBe('expired');
  });
  it('tracks permission lifecycle without requesting on initialization', () => { let p = initialCallPermissions(); expect(p).toEqual({ microphone: 'unknown', camera: 'unknown' }); p = transitionPermission(p, 'microphone', 'requested'); p = transitionPermission(p, 'microphone', 'granted'); p = transitionPermission(p, 'microphone', 'active'); p = transitionPermission(p, 'microphone', 'released'); expect(p.microphone).toBe('released'); expect(() => transitionPermission(p, 'camera', 'active')).toThrow(); });
  it('authorizes a call, persists it, and rejects identity changes', async () => {
    const verifier = { isParticipant: async () => true, getVerification: async () => 'verified' as const, identityBinding: async () => 'binding' };
    const service = new CallService(new MemoryCallRepository(), new CallAuthorization(verifier), undefined, () => 1_000);
    const participants = [{ participantId: 'a', identityId: 'ia', verification: 'verified' as const }, { participantId: 'b', identityId: 'ib', verification: 'verified' as const }] as const;
    const created = await service.invite('11111111-1111-4111-8111-111111111111', participants, 'binding');
    expect(created.state).toBe('inviting');
    await expect(service.event(created.callId, 'accept')).resolves.toMatchObject({ state: 'accepted' });
    const changed = new CallAuthorization({ isParticipant: async () => true, getVerification: async () => 'changed-pending-review' as const, identityBinding: async () => 'binding' });
    await expect(changed.assertSession({ ...created, state: 'idle' })).rejects.toThrow('review');
  });
  it('serializes duplicate concurrent accepts so only one transition wins', async () => {
    const verifier = { isParticipant: async () => true, getVerification: async () => 'verified' as const, identityBinding: async () => 'binding' };
    const repository = new MemoryCallRepository();
    const service = new CallService(repository, new CallAuthorization(verifier), undefined, () => 1_000);
    const participants = [{ participantId: 'a', identityId: 'ia', verification: 'verified' as const }, { participantId: 'b', identityId: 'ib', verification: 'verified' as const }] as const;
    const call = await service.invite('11111111-1111-4111-8111-111111111111', participants, 'binding');
    const results = await Promise.allSettled([service.event(call.callId, 'accept'), service.event(call.callId, 'accept')]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(await service.get(call.callId)).toMatchObject({ state: 'accepted' });
  });
});
