import { advertisedRelayFeatures, mayWriteSessionStart, SESSION_REPAIR_AUTH_FEATURE } from './sessionStartGuard';

describe('K3-308 session-start writer guard', () => {
    it('allows kind 4 only to a peer device that advertised session-repair-auth-v1', () => {
        expect(mayWriteSessionStart((feature) => feature === SESSION_REPAIR_AUTH_FEATURE)).toBe(true);
        expect(mayWriteSessionStart((feature) => feature === 'room-message-v1')).toBe(false);
    });

    it('falls back to today\'s behaviour when the peer is unknown, offline or the lookup fails', () => {
        expect(mayWriteSessionStart(undefined)).toBe(false);
        expect(mayWriteSessionStart(() => false)).toBe(false);
        expect(mayWriteSessionStart(() => { throw new Error('room not joined'); })).toBe(false);
        expect(mayWriteSessionStart((() => 'yes') as unknown as (feature: string) => boolean)).toBe(false);
    });
});

describe('K3-308 advertised relay hints', () => {
    it('advertises session-repair-auth-v1 only while honouring is on', () => {
        expect(advertisedRelayFeatures(['room-message-v1'], false)).toEqual(['room-message-v1']);
        expect(advertisedRelayFeatures(['room-message-v1'], true)).toEqual(['room-message-v1', SESSION_REPAIR_AUTH_FEATURE]);
    });
});
