import { DeviceProofClient } from '../devices/deviceProofClient';
import { generateKeyPairSync, sign as ed25519Sign, verify as cryptoVerify, webcrypto } from 'crypto';
import type { SecureStorage, TransportManager, EncryptedEnvelope } from '../core/contracts';
import type { VodozemacAccountHandle } from '../identity/vodozemacIdentity';
import type { VodozemacSessionHandle } from '../core/vodozemacCryptoSession';
import { sessionRepairRollout, SESSION_ARCHIVE_RECORD, SESSION_REPAIR_REPLAY_RECORD } from './sessionRepair';
import { canonicalRepairRequest, parseRepairRequest, type RepairRequestFields } from './sessionRepairRequest';
import { ModernConversation, UNDECRYPTABLE_ATTEMPTS, UNDECRYPTABLE_NOTICE, purgeRemovedConversation, staleTabLease, type SignedModernInvitation } from './modernConversation';

it('treats a tab lease that is not refreshed as a closed tab, and a refreshed one as a live tab', () => {
    // K3-206: after a reload or a killed tab, the old lease lingers up to 15 s and must not block the new page.
    const now = 1_000_000;
    const lease = `other-tab:${now + 10_000}`;
    expect(staleTabLease(lease, lease, 'me', now)).toBe('stale');
    expect(staleTabLease(lease, `other-tab:${now + 15_000}`, 'me', now)).toBe('live');
    expect(staleTabLease(lease, null, 'me', now)).toBe('stale');
    expect(staleTabLease(lease, `other-tab:${now - 1}`, 'me', now)).toBe('stale');
    expect(staleTabLease(lease, `me:${now + 15_000}`, 'me', now)).toBe('stale');
});
import { publishVodozemacBundle, fetchVodozemacBundle, claimVodozemacOneTimeKey, renewVodozemacBundle, fetchAuthenticatedRoutingIdentity, replenishAuthenticatedPrekeys } from '../api/prekeys';
import { AuthenticatedCallSignalTransport } from '../calls/authenticatedTransport';
import { SecureStorageDeviceLifecyclePersistence } from '../devices/runtime';
import { fingerprintVodozemacIdentity } from '../identity/vodozemacIdentity';
import { ContactIdentityRegistry } from '../identity/contactIdentityRegistry';
import { decodeRoomMessage, encodeRoomMessageV1, ROOM_MESSAGE_V1_FEATURE } from './roomMessageV1';
import { readRoomMessageVersionFloor, roomMessageVersionFloorRecordId, ROOM_MESSAGE_VERSION_FLOOR_RECORD } from './roomMessageVersionFloor';
import { envelopeIdForEnvelope } from '../delivery/envelopeIdentity';

jest.mock('../api/prekeys', () => ({
    publishVodozemacBundle: jest.fn(), fetchVodozemacBundle: jest.fn(), claimVodozemacOneTimeKey: jest.fn(), renewVodozemacBundle: jest.fn(), fetchAuthenticatedRoutingIdentity: jest.fn(), replenishAuthenticatedPrekeys: jest.fn(),
}));
// Bootstrap is exercised against the durable authority integration suite. These
// conversation tests model its already-verified result so their fake WASM
// account does not stand in for an identity signer.
jest.mock('../devices/bootstrap', () => ({
    bootstrapFirstDevice: jest.fn(async (_signer: unknown, input: { deviceId: string; deviceIdentityReference: string }) => ({
        accountIdentityReference: 'account-test', deviceId: input.deviceId, deviceIdentityReference: input.deviceIdentityReference, trustEpoch: 1,
    })),
}));
Object.assign(globalThis, { window: { btoa: (value: string) => Buffer.from(value, 'binary').toString('base64'), atob: (value: string) => Buffer.from(value, 'base64').toString('binary') } });
if (!globalThis.crypto) Object.defineProperty(globalThis, 'crypto', { value: webcrypto });

const room = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const localAddress = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const remoteAddress = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const key = (byte: number) => Buffer.alloc(32, byte).toString('base64url');
const rawEd25519Public = (pair: any): string => pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');
const localSigningPair = generateKeyPairSync('ed25519');
const remoteSigningPair = generateKeyPairSync('ed25519');
const bundle = { version: 1 as const, protocol: 'vodozemac-olm-v1' as const,
    identity: { curve25519: key(3), ed25519: rawEd25519Public(remoteSigningPair) }, oneTimeKeys: [{ id: 'otk-remote-test', key: key(5) }] };
const remoteCommitment = async (): Promise<string> => fingerprintVodozemacIdentity(bundle.identity);
const signedInvitation = async (overrides: { roomId?: string; capabilities?: readonly ('join-introduction-v1' | 'room-message-v1')[]; createdAt?: number; expiresAt?: number } = {}): Promise<SignedModernInvitation> => {
    const now = Date.now();
    const unsigned = { version: 2 as const, type: 'k3ncrypt-first-contact-invitation' as const, invitationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', roomId: overrides.roomId ?? room,
        controlCapability: key(9), inviterAddress: remoteAddress, identityCommitment: await remoteCommitment(), capabilities: (overrides.capabilities ?? ['join-introduction-v1', 'room-message-v1']) as SignedModernInvitation['capabilities'],
        createdAt: overrides.createdAt ?? now, expiresAt: overrides.expiresAt ?? now + 24 * 60 * 60 * 1000 };
    return { ...unsigned, signature: ed25519Sign(null, Buffer.from(`K3NCRYPT_FIRST_CONTACT_INVITATION_V2\0${JSON.stringify(unsigned)}`), remoteSigningPair.privateKey).toString('base64url') };
};

class Storage implements SecureStorage {
    async compareAndSwapRecords(updates: readonly import('../core/contracts').SecureRecordUpdate[]): Promise<boolean> {
        if (updates.some((item) => { const old = this.values.get(`${item.recordType}:${item.recordId}`); return old === undefined ? item.expected !== undefined : item.expected === undefined || !Buffer.from(old).equals(Buffer.from(item.expected)); })) return false;
        const fail = this.failNextCas;
        this.failNextCas = undefined;
        if (fail === 'before') throw new Error('simulated transaction abort');
        for (const item of updates) this.values.set(`${item.recordType}:${item.recordId}`, item.next.slice(0));
        if (fail === 'after') throw new Error('simulated uncertain transaction completion');
        return true;
    }
    private readonly values = new Map<string, ArrayBuffer>();
    failNextCas?: 'before' | 'after';
    async initializeWithPassphrase() {}
    async unlock() {}
    lock() {}
    async changeUnlockSecret() {}
    isLocked() { return false; }
    async read(type: string, id: string) { return this.values.get(`${type}:${id}`)?.slice(0); }
    async write(type: string, id: string, value: ArrayBuffer) { this.values.set(`${type}:${id}`, value.slice(0)); }
    async delete(type: string, id: string) { this.values.delete(`${type}:${id}`); }
    async listRecordIds(type: string, limit: number) {
        const ids = [...this.values.keys()].filter((k) => k.startsWith(`${type}:`)).map((k) => k.slice(type.length + 1));
        return { recordIds: ids.slice(0, limit), truncated: ids.length > limit };
    }
    async withVodozemacPickleKey<T>(fn: (key: Uint8Array) => Promise<T>) { return fn(new Uint8Array(32)); }
}

const readReplayEntries = async <T>(storage: SecureStorage, recordType: string, recordId: string): Promise<T[]> => {
    const bytes = await storage.read(recordType, recordId);
    if (!bytes) return [];
    const value = JSON.parse(new TextDecoder().decode(bytes)) as { version?: number; ids?: T[]; events?: T[]; segmentCount?: number };
    if (value.version === 1) return (value.ids ?? value.events ?? []) as T[];
    const segments = await Promise.all(Array.from({ length: value.segmentCount ?? 0 }, (_, index) =>
        storage.read(recordType, `${recordId}:replay:${index}`)));
    return segments.flatMap((segment) => segment ? (JSON.parse(new TextDecoder().decode(segment)) as { entries: T[] }).entries : []);
};

let encryptions = 0;
let outboundSessionCreations = 0;
let inboundSessionCreations = 0;
let sessionDecryptions = 0;
let decryptedBytes: Uint8Array | undefined;
let poisonedCiphertext: string | undefined;
let encryptedPlaintexts: Uint8Array[] = [];
/** K3-308: ciphertext -> the only session tag that opens it (tag = first stored byte; sessions made here have tag 0). */
const archiveOnly = new Map<string, number>();
let sessionLoads = 0;
const session = (tag = 0): VodozemacSessionHandle => ({
    sessionId: () => 'session-test',
    encrypt: (plaintext) => { encryptions++; encryptedPlaintexts.push(plaintext.slice()); return JSON.stringify({ version: 1, message_type: 0, ciphertext: `opaque-${encryptions}` }); },
    decrypt: (wire: string) => { sessionDecryptions++; if (poisonedCiphertext && wire.includes(poisonedCiphertext)) throw new Error('simulated Olm decrypt failure');
        for (const [ciphertext, only] of archiveOnly) if (wire.includes(ciphertext) && tag !== only) throw new Error('simulated Olm decrypt failure (other session)'); // A real decrypt returns fresh bytes; production wipes them after use, so never hand out the shared array.
        return decryptedBytes?.slice() ?? new Uint8Array([1, 1, ...new TextEncoder().encode('restored established message')]); }, saveSession: () => new Uint8Array([1, 2]),
});
const account = (): VodozemacAccountHandle => ({
    identityKeys: () => JSON.stringify({ curve25519: key(1), ed25519: rawEd25519Public(localSigningPair) }),
    signControlEvent: (payload) => ed25519Sign(null, Buffer.from(payload), localSigningPair.privateKey).toString('base64url'),
    availableOneTimeKeys: () => [key(6)], fallbackKey: () => key(7),
    generateOneTimeKeys: () => undefined, generateFallbackKey: () => undefined,
    markKeysAsPublished: () => undefined, saveAccount: () => 'encrypted-account',
    createOutboundSession: () => { outboundSessionCreations++; return session(); },
    createInboundSession: () => {
        inboundSessionCreations++;
        const plaintext = decryptedBytes?.slice() ?? new Uint8Array([1, 1, ...new TextEncoder().encode('android first message')]);
        return { takeSession: () => session(), plaintext: () => plaintext };
    },
});
const loader = async () => ({ protocolVersion: 1 as const,
    accountFactory: { createAccount: account, loadAccount: account },
    sessionFactory: { loadSession: (bytes: Uint8Array) => { sessionLoads++; return session(bytes[0]); } } });

const fakeTransport = (supportsJoinIntroduction = false, failSends = 0, supportsRoomMessage = false, requiresRoomMessageV1 = false, terminalRejects = 0) => {
    const sent: EncryptedEnvelope[] = [];
    let beforeSubmitReturns: ((relayId: string) => Promise<void>) | undefined;
    const transport = {
        start: async () => undefined, stop: async () => undefined, join: () => undefined,
        sendEnvelope: async (_channel: unknown, envelope: EncryptedEnvelope) => {
            if (failSends > 0) { failSends -= 1; throw new Error('simulated relay interruption'); }
            sent.push(envelope);
            if (terminalRejects > 0) { terminalRejects -= 1; return { id: `relay-${sent.length}`, terminalRejection: true as const }; }
            await beforeSubmitReturns?.(`relay-${sent.length}`);
            return { id: `relay-${sent.length}` };
        },
        activeTransport: () => undefined as unknown as import('../core/contracts').Transport,
        requiresRoomMessageV1,
        peerSupportsFeature: (feature: string) => (feature === 'join-introduction-v1' && supportsJoinIntroduction) ||
            (feature === ROOM_MESSAGE_V1_FEATURE && supportsRoomMessage),
    } as unknown as TransportManager & { peerSupportsFeature: (feature: string) => boolean };
    transport.activeTransport = () => transport as unknown as import('../core/contracts').Transport;
    return { transport, sent, setBeforeSubmitReturns: (callback: (relayId: string) => Promise<void>) => { beforeSubmitReturns = callback; } };
};

const signedJoinIntroductionPlaintext = async (overrides: Partial<{ eventId: string; conversationId: string; senderAddress: string; identityCommitment: string }> = {}): Promise<Uint8Array> => {
    const unsigned = {
        version: 1 as const,
        type: 'join-introduction' as const,
        eventId: overrides.eventId ?? 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        conversationId: overrides.conversationId ?? room,
        senderAddress: overrides.senderAddress ?? remoteAddress,
        identityCommitment: overrides.identityCommitment ?? await remoteCommitment(),
        createdAt: Date.now(),
    };
    const payloadBase = unsigned;
    const signature = ed25519Sign(null, Buffer.from(JSON.stringify(payloadBase)), remoteSigningPair.privateKey).toString('base64url');
    const body = new TextEncoder().encode(JSON.stringify({ ...payloadBase, signature }));
    const magic = new Uint8Array([0x00, 0x4b, 0x33, 0x4e, 0x43, 0x49, 0x01]);
    const result = new Uint8Array(2 + magic.length + body.length);
    result.set([1, 1]);
    result.set(magic, 2);
    result.set(body, 2 + magic.length);
    return result;
};

const seedVerifiedContact = async (storage: Storage, contactId: string): Promise<void> => {
    await storage.write('contact-identity', contactId, new TextEncoder().encode(JSON.stringify({
        contactId,
        identityId: await remoteCommitment(),
        algorithm: 'Olm-Curve25519+Ed25519',
        publicKey: Buffer.from(JSON.stringify(bundle.identity)).toString('base64url'),
        verification: 'unverified',
        changeStatus: 'unchanged',
    })).buffer as ArrayBuffer);
};

const setContactChangeStatus = async (storage: Storage, contactId: string, changeStatus: 'unchanged' | 'changed-pending-review'): Promise<void> => {
    const bytes = await storage.read('contact-identity', contactId);
    if (!bytes) throw new Error('Test contact is missing.');
    const contact = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    contact.changeStatus = changeStatus;
    await storage.write('contact-identity', contactId, new TextEncoder().encode(JSON.stringify(contact)).buffer as ArrayBuffer);
};

const messageAcceptance = (storage: Storage, received?: string[]) => async (text: string, id: string) => {
    const expected = await storage.read('product-messages', room);
    const current = expected ? JSON.parse(new TextDecoder().decode(expected)) as Array<Record<string, unknown>> : [];
    const existing = current.find((message) => message.id === id);
    if (existing && existing.text !== text) throw new Error('Accepted message identity conflicts with saved history.');
    const next = existing ? current : [...current, {
        id, sender: 'contact', text, type: 'received', timestamp: '2026-01-01T00:00:00.000Z',
    }];
    return {
        updates: [{
            recordType: 'product-messages', recordId: room, expected,
            next: new TextEncoder().encode(JSON.stringify(next)).buffer as ArrayBuffer,
        }],
        afterCommit: async () => { received?.push(text); },
    };
};

const sentHistoryUpdate = (storage: Storage, text: string) => async (id: string) => {
    const expected = await storage.read('product-messages', room);
    const current = expected ? JSON.parse(new TextDecoder().decode(expected)) as Array<Record<string, unknown>> : [];
    const next = [...current, { id, sender: 'self', text, type: 'sent', timestamp: '2026-01-01T00:00:00.000Z', delivery: 'pending' }];
    return { recordType: 'product-messages', recordId: room, expected,
        next: new TextEncoder().encode(JSON.stringify(next)).buffer as ArrayBuffer };
};

const verifiedPeerPair = async (aliceFailSends = 0) => {
    jest.mocked(publishVodozemacBundle)
        .mockResolvedValueOnce({ address: localAddress, renewalProof: 'r'.repeat(43) })
        .mockResolvedValueOnce({ address: remoteAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);

    const aliceStorage = new Storage();
    const bobStorage = new Storage();
    const aliceTransport = fakeTransport(false, aliceFailSends);
    const bobTransport = fakeTransport();
    const aliceMessages: string[] = [];
    const bobMessages: string[] = [];
    const alice = new ModernConversation(aliceStorage, loader, aliceTransport.transport);
    const bob = new ModernConversation(bobStorage, loader, bobTransport.transport);
    await alice.connect(room, key(9), remoteAddress, await remoteCommitment(), messageAcceptance(aliceStorage, aliceMessages));
    await bob.connect(room, key(9), localAddress, await remoteCommitment(), messageAcceptance(bobStorage, bobMessages));
    await seedVerifiedContact(aliceStorage, remoteAddress);
    await seedVerifiedContact(bobStorage, localAddress);
    await Promise.all([alice.verifyContact(true), bob.verifyContact(true)]);

    return { alice, bob, aliceStorage, bobStorage, aliceTransport, bobTransport, aliceMessages, bobMessages };
};

it('keeps a ModernConversation and its transport permanently bound to the first room', async () => {
    const pair = await verifiedPeerPair();
    try {
        await expect(pair.alice.connect('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', key(9))).rejects.toThrow('cannot change its bound room');
    } finally {
        await Promise.all([pair.alice.close(false), pair.bob.close(false)]);
    }
});

const receiveFirstMessage = (conversation: ModernConversation, envelope: EncryptedEnvelope, senderAddress: string): Promise<boolean> =>
    (conversation as unknown as { receive: (value: EncryptedEnvelope, sender: string) => Promise<boolean> }).receive(envelope, senderAddress);
const receiveDecision = (conversation: ModernConversation, envelope: EncryptedEnvelope, senderAddress: string): Promise<import('../core/contracts').InboundTransportDecision> =>
    (conversation as unknown as { decideInbound: (value: EncryptedEnvelope, sender: string) => Promise<import('../core/contracts').InboundTransportDecision> }).decideInbound(envelope, senderAddress);

beforeEach(() => {
    // Fake-WASM unit fixture: real signed proofs and Mongo are exercised separately.
    jest.spyOn(DeviceProofClient.prototype, 'acquire').mockResolvedValue({ deviceAuthorizationProof: { nonce: 'unit-proof' }, proofNonce: 'unit-proof' } as never);
    jest.mocked(fetchAuthenticatedRoutingIdentity).mockRejectedValue(Object.assign(new Error('Authenticated routing recovery unavailable'), { status: 403 }));
    jest.mocked(replenishAuthenticatedPrekeys).mockRejectedValue(Object.assign(new Error('Authenticated routing recovery unavailable'), { status: 403 }));
    jest.clearAllMocks(); encryptions = 0; outboundSessionCreations = 0; inboundSessionCreations = 0; sessionDecryptions = 0; decryptedBytes = undefined; encryptedPlaintexts = []; });

it('registers and removes the existing relay peer-disconnect observer', () => {
    const conversation = new ModernConversation(new Storage(), loader, fakeTransport().transport);
    const observer = jest.fn();
    const unsubscribe = conversation.onPeerDisconnect(observer);
    const subscriptions = (conversation as unknown as { subscriptions: Map<string, Set<(...args: unknown[]) => void>> }).subscriptions;
    subscriptions.get('on-alice-disconnect')?.forEach((callback) => callback());
    expect(observer).toHaveBeenCalledTimes(1);
    unsubscribe();
    expect(subscriptions.has('on-alice-disconnect')).toBe(false);
});

it('rejects malformed UTF-8 without recording a replay marker', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const conversation = new ModernConversation(storage, loader, fakeTransport().transport);
    const delivered = jest.fn(messageAcceptance(storage));
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), delivered);
    await conversation.send('establish session');
    decryptedBytes = new Uint8Array([0xc3, 0x28]);
    const envelope: EncryptedEnvelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1, olmMessage: JSON.stringify({ version: 1, message_type: 1, ciphertext: 'opaque' }) } };
    await expect((conversation as unknown as { receive: (value: EncryptedEnvelope, sender: string) => Promise<boolean> }).receive(envelope, remoteAddress)).rejects.toThrow();
    expect(delivered).not.toHaveBeenCalled();
    expect(await storage.read('modern-seen', room)).toBeUndefined();
    await conversation.close();
});

it('does not mark a message seen until durable consumer acceptance succeeds', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const conversation = new ModernConversation(storage, loader, fakeTransport().transport);
    let fail = true;
    const persistMessage = messageAcceptance(storage);
    const delivered = jest.fn(async (text: string, id: string) => {
        if (fail) throw new Error('persistence unavailable');
        return persistMessage(text, id);
    });
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), delivered);
    await conversation.send('establish session');
    const envelope: EncryptedEnvelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1, olmMessage: JSON.stringify({ version: 1, message_type: 1, ciphertext: 'opaque' }) } };
    const receive = (conversation as unknown as { receive: (value: EncryptedEnvelope, sender: string) => Promise<boolean> }).receive.bind(conversation);
    await expect(receive(envelope, remoteAddress)).rejects.toThrow('persistence unavailable');
    expect(await storage.read('modern-seen', room)).toBeUndefined();
    expect(await storage.read('modern-seen-m1-v1', room)).toBeUndefined();
    expect(await storage.read('product-messages', room)).toBeUndefined();
    fail = false;
    await expect(receive(envelope, remoteAddress)).resolves.toBe(true);
    expect(delivered).toHaveBeenCalledTimes(2);
    expect(JSON.parse(new TextDecoder().decode((await storage.read('modern-seen', room))!))).toHaveLength(1);
    expect(await readReplayEntries(storage, 'modern-seen-m1-v1', room)).toHaveLength(1);
    expect(JSON.parse(new TextDecoder().decode((await storage.read('product-messages', room))!))).toHaveLength(1);
    await expect(receive(envelope, remoteAddress)).resolves.toBe(true);
    expect(delivered).toHaveBeenCalledTimes(2);
    await conversation.close();
});

it('recovers an aborted established-session acceptance after restart and redelivery', async () => {
    const pair = await verifiedPeerPair();
    await pair.alice.sendWithReceipt('establish the receive session');
    await receiveFirstMessage(pair.bob, pair.aliceTransport.sent[0], localAddress);
    await pair.alice.sendWithReceipt('recover this message');
    const envelope = pair.aliceTransport.sent[1];
    const beforeSession = await pair.bobStorage.read('vodozemac-session', room);
    const beforeLegacy = await pair.bobStorage.read('modern-seen', room);
    const beforeM1 = await pair.bobStorage.read('modern-seen-m1-v1', room);
    const beforeMessages = await pair.bobStorage.read('product-messages', room);
    decryptedBytes = new Uint8Array([1, 1, ...new TextEncoder().encode('recover this message')]);
    pair.bobStorage.failNextCas = 'before';

    await expect(receiveFirstMessage(pair.bob, envelope, localAddress)).rejects.toThrow();
    expect(await pair.bobStorage.read('vodozemac-session', room)).toEqual(beforeSession);
    expect(await pair.bobStorage.read('modern-seen', room)).toEqual(beforeLegacy);
    expect(await pair.bobStorage.read('modern-seen-m1-v1', room)).toEqual(beforeM1);
    expect(await pair.bobStorage.read('product-messages', room)).toEqual(beforeMessages);
    const decryptionsAfterAbort = sessionDecryptions;
    expect(decryptionsAfterAbort).toBeGreaterThan(0);

    await pair.bob.close();
    const restarted = new ModernConversation(pair.bobStorage, loader, fakeTransport().transport);
    await restarted.connect(room, key(9), localAddress, await remoteCommitment(), messageAcceptance(pair.bobStorage, pair.bobMessages));
    decryptedBytes = new Uint8Array([1, 1, ...new TextEncoder().encode('recover this message')]);
    await expect(receiveFirstMessage(restarted, envelope, localAddress)).resolves.toBe(true);
    expect(sessionDecryptions).toBe(decryptionsAfterAbort + 1);
    expect(pair.bobMessages).toEqual(['android first message', 'recover this message']);
    const afterAcceptance = sessionDecryptions;
    await expect(receiveFirstMessage(restarted, envelope, localAddress)).resolves.toBe(true);
    expect(sessionDecryptions).toBe(afterAcceptance);
    expect(await readReplayEntries(pair.bobStorage, 'modern-seen-m1-v1', room)).toHaveLength(2);
    expect(JSON.parse(new TextDecoder().decode((await pair.bobStorage.read('product-messages', room))!))).toHaveLength(2);

    await restarted.close();
    await pair.alice.close();
});

it('resolves an uncertain completed transaction from durable state without accepting twice', async () => {
    const pair = await verifiedPeerPair();
    await pair.alice.sendWithReceipt('establish the receive session');
    await receiveFirstMessage(pair.bob, pair.aliceTransport.sent[0], localAddress);
    await pair.alice.sendWithReceipt('commit despite lost completion signal');
    const envelope = pair.aliceTransport.sent[1];
    decryptedBytes = new Uint8Array([1, 1, ...new TextEncoder().encode('commit despite lost completion signal')]);
    pair.bobStorage.failNextCas = 'after';

    await expect(receiveFirstMessage(pair.bob, envelope, localAddress)).resolves.toBe(true);
    expect(await readReplayEntries(pair.bobStorage, 'modern-seen-m1-v1', room)).toHaveLength(2);
    expect(JSON.parse(new TextDecoder().decode((await pair.bobStorage.read('product-messages', room))!))).toHaveLength(2);
    const afterCommit = sessionDecryptions;
    await expect(receiveFirstMessage(pair.bob, envelope, localAddress)).resolves.toBe(true);
    expect(sessionDecryptions).toBe(afterCommit);

    await pair.bob.close();
    await pair.alice.close();
});

it('recognizes a previously accepted exact envelope before a second decrypt', async () => {
    const pair = await verifiedPeerPair();
    await pair.alice.sendWithReceipt('single receiver delivery');
    const envelope = pair.aliceTransport.sent[0];

    await expect(receiveFirstMessage(pair.bob, envelope, localAddress)).resolves.toBe(true);
    expect(pair.bobMessages).toEqual(['android first message']);
    const m1 = (await readReplayEntries<string>(pair.bobStorage, 'modern-seen-m1-v1', room))[0];
    expect(m1).toMatch(/^v1:[0-9a-f]{64}$/);
    expect(JSON.parse(new TextDecoder().decode((await pair.bobStorage.read('modern-seen', room))!))).toHaveLength(1);
    expect(JSON.parse(new TextDecoder().decode((await pair.bobStorage.read('product-messages', room))!))[0].id).toBe(m1);
    const inboundSessions = inboundSessionCreations;
    const decryptions = sessionDecryptions;

    const reordered = {
        data: { olmMessage: (envelope.data as { olmMessage: string }).olmMessage, version: 1 },
        strategy: 'vodozemac-olm-v1',
        version: 2,
    } as EncryptedEnvelope;
    await expect(receiveFirstMessage(pair.bob, reordered, localAddress)).resolves.toBe(true);
    await expect(receiveFirstMessage(pair.bob, envelope, localAddress)).resolves.toBe(true);
    expect(inboundSessionCreations).toBe(inboundSessions);
    expect(sessionDecryptions).toBe(decryptions);
    expect(pair.bobMessages).toEqual(['android first message']);

    await pair.alice.close();
    await pair.bob.close();

    const restarted = new ModernConversation(pair.bobStorage, loader, fakeTransport().transport);
    await restarted.connect(room, key(9), localAddress, await remoteCommitment(), messageAcceptance(pair.bobStorage, pair.bobMessages));
    await expect(receiveFirstMessage(restarted, reordered, localAddress)).resolves.toBe(true);
    expect(sessionDecryptions).toBe(decryptions);
    expect(pair.bobMessages).toEqual(['android first message']);
    await restarted.close();
});

it('suppresses a legacy-only replay marker before decrypt without fabricating M1 history', async () => {
    const pair = await verifiedPeerPair();
    await pair.alice.sendWithReceipt('legacy replay');
    const envelope = pair.aliceTransport.sent[0];
    const digestBytes = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(envelope))));
    const digest = Array.from(digestBytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    await pair.bobStorage.write('modern-seen', room, new TextEncoder().encode(JSON.stringify([digest])).buffer as ArrayBuffer);
    const decryptions = sessionDecryptions;

    await expect(receiveFirstMessage(pair.bob, envelope, localAddress)).resolves.toBe(true);
    expect(sessionDecryptions).toBe(decryptions);
    expect(pair.bobMessages).toEqual([]);
    expect(await pair.bobStorage.read('modern-seen-m1-v1', room)).toBeUndefined();
    expect(await pair.bobStorage.read('product-messages', room)).toBeUndefined();

    await pair.bob.close();
    await pair.alice.close();
});

it('serializes concurrent live and mailbox copies through one pre-decrypt M1 check', async () => {
    const pair = await verifiedPeerPair();
    await pair.alice.sendWithReceipt('overlapping relay delivery');
    const envelope = pair.aliceTransport.sent[0];
    const before = sessionDecryptions;

    const results = await Promise.all([
        receiveFirstMessage(pair.bob, envelope, localAddress),
        receiveFirstMessage(pair.bob, { ...envelope }, localAddress),
    ]);
    expect(results).toEqual([true, true]);
    expect(inboundSessionCreations).toBe(1);
    expect(sessionDecryptions).toBe(before);
    expect(pair.bobMessages).toEqual(['android first message']);
    expect(JSON.parse(new TextDecoder().decode((await pair.bobStorage.read('product-messages', room))!))).toHaveLength(1);

    await pair.bob.close();
    await pair.alice.close();
});

it('retries the identical persisted envelope after a lost ACK and after restart', async () => {
    encryptions = 0;
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const firstTransport = fakeTransport();
    const first = new ModernConversation(storage, loader, firstTransport.transport);
    await first.connect(room, key(9), remoteAddress, await remoteCommitment());
    expect(claimVodozemacOneTimeKey).not.toHaveBeenCalled();
    expect(outboundSessionCreations).toBe(0);
    await first.send('hello');
    expect(claimVodozemacOneTimeKey).toHaveBeenCalledTimes(1);
    expect(outboundSessionCreations).toBe(1);
    expect(encryptions).toBe(1);
    expect(firstTransport.sent).toHaveLength(1);
    const baseline = Date.now();
    const now = jest.spyOn(Date, 'now').mockReturnValue(baseline + 6000);
    await first.retryPending();
    expect(firstTransport.sent).toHaveLength(2);
    expect(firstTransport.sent[1]).toEqual(firstTransport.sent[0]);
    await first.close();
    now.mockRestore();

    const secondTransport = fakeTransport();
    const second = new ModernConversation(storage, loader, secondTransport.transport);
    const later = jest.spyOn(Date, 'now').mockReturnValue(baseline + 12000);
    await second.connect(room, key(9), remoteAddress, await remoteCommitment());
    await second.retryPending();
    expect(secondTransport.sent[0]).toEqual(firstTransport.sent[0]);
    expect(encryptions).toBe(1);
    await second.close();
    later.mockRestore();
});

it('commits the first-send account, ratchet, outbox, history, and local origin before relay submission', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const transport = fakeTransport();
    const conversation = new ModernConversation(storage, loader, transport.transport);
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment());
    expect(await storage.read('vodozemac-session', room)).toBeUndefined();
    const compareAndSwap = jest.spyOn(storage, 'compareAndSwapRecords');

    const clientId = await conversation.sendWithReceipt('atomic first send', sentHistoryUpdate(storage, 'atomic first send'));
    const senderCommit = compareAndSwap.mock.calls.find(([updates]) =>
        ['vodozemac-account', 'vodozemac-session', 'modern-outbox', 'product-messages', 'conversation-protocol', 'conversation-session-audit']
            .every((type) => updates.some((item) => item.recordType === type)));
    expect(senderCommit).toBeDefined();
    expect(transport.sent).toHaveLength(1);
    expect(Object.keys(transport.sent[0]).sort()).toEqual(['data', 'strategy', 'version']);
    const pending = JSON.parse(new TextDecoder().decode((await storage.read('modern-outbox', room))!));
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ clientId, envelope: transport.sent[0], senderOrigin: { version: 1, basis: 'durable-commit' } });
    const history = JSON.parse(new TextDecoder().decode((await storage.read('product-messages', room))!));
    expect(history).toContainEqual(expect.objectContaining({ id: clientId, text: 'atomic first send', type: 'sent', delivery: 'pending' }));
    expect(JSON.parse(new TextDecoder().decode((await storage.read('conversation-protocol', room))!))).toHaveProperty('sessionId');
    await conversation.close();
});

it('rolls back in-memory first-send advancement when the sender transaction aborts and submits nothing', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const transport = fakeTransport();
    const conversation = new ModernConversation(storage, loader, transport.transport);
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment());
    storage.failNextCas = 'before';

    await expect(conversation.sendWithReceipt('abort this send', sentHistoryUpdate(storage, 'abort this send'))).rejects.toThrow();
    expect(transport.sent).toHaveLength(0);
    expect(await storage.read('vodozemac-session', room)).toBeUndefined();
    expect(await storage.read('modern-outbox', room)).toBeUndefined();
    expect(await storage.read('product-messages', room)).toBeUndefined();
    expect(JSON.parse(new TextDecoder().decode((await storage.read('conversation-protocol', room))!)).sessionId).toBeUndefined();
    expect(encryptions).toBe(1);

    await expect(conversation.sendWithReceipt('new explicit send')).resolves.toBeTruthy();
    expect(transport.sent).toHaveLength(1);
    expect(encryptions).toBe(2);
    await conversation.close();
});

it('keeps an established ratchet and sender history unchanged when its outbound commit aborts', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const transport = fakeTransport();
    const conversation = new ModernConversation(storage, loader, transport.transport);
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment());
    await conversation.sendWithReceipt('seed established session');
    await conversation.acceptDelivery('relay-1');
    const beforeSession = await storage.read('vodozemac-session', room);
    const beforeHistory = await storage.read('product-messages', room);
    const beforeEncryptionCount = encryptions;
    const beforeSubmissionCount = transport.sent.length;
    storage.failNextCas = 'before';

    await expect(conversation.sendWithReceipt('must remain uncommitted', sentHistoryUpdate(storage, 'must remain uncommitted'))).rejects.toThrow();
    expect(await storage.read('vodozemac-session', room)).toEqual(beforeSession);
    expect(JSON.parse(new TextDecoder().decode((await storage.read('modern-outbox', room))!))).toEqual([]);
    expect(await storage.read('product-messages', room)).toEqual(beforeHistory);
    expect(transport.sent).toHaveLength(beforeSubmissionCount);
    expect(encryptions).toBe(beforeEncryptionCount + 1);
    await conversation.close();
});

it('restores the old first-send account and session if sender history preparation fails', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const transport = fakeTransport();
    const conversation = new ModernConversation(storage, loader, transport.transport);
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment());

    await expect(conversation.sendWithReceipt('history preparation fault', async () => { throw new Error('history persistence unavailable'); })).rejects.toThrow();
    expect(await storage.read('vodozemac-session', room)).toBeUndefined();
    expect(await storage.read('modern-outbox', room)).toBeUndefined();
    expect(JSON.parse(new TextDecoder().decode((await storage.read('conversation-protocol', room))!)).sessionId).toBeUndefined();
    expect(transport.sent).toHaveLength(0);
    expect(encryptions).toBe(1);
    await conversation.close();
});

it('recovers an uncertain completed sender transaction without re-encrypting', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const transport = fakeTransport();
    const conversation = new ModernConversation(storage, loader, transport.transport);
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment());
    storage.failNextCas = 'after';

    const clientId = await conversation.sendWithReceipt('commit then lose completion', sentHistoryUpdate(storage, 'commit then lose completion'));
    expect(encryptions).toBe(1);
    expect(transport.sent).toHaveLength(1);
    expect(JSON.parse(new TextDecoder().decode((await storage.read('modern-outbox', room))!))[0])
        .toMatchObject({ clientId, envelope: transport.sent[0], senderOrigin: { version: 1, basis: 'durable-commit' } });
    expect(JSON.parse(new TextDecoder().decode((await storage.read('product-messages', room))!)))
        .toContainEqual(expect.objectContaining({ id: clientId, text: 'commit then lose completion' }));
    await conversation.close();
});

it('returns the durable pending id when dispatch cannot reread the committed outbox', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const transport = fakeTransport();
    const conversation = new ModernConversation(storage, loader, transport.transport);
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment());
    const commit = storage.compareAndSwapRecords.bind(storage);
    let failOutboxRead = false;
    jest.spyOn(storage, 'compareAndSwapRecords').mockImplementation(async (updates) => {
        const committed = await commit(updates);
        if (committed && updates.some((item) => item.recordType === 'modern-outbox')) failOutboxRead = true;
        return committed;
    });
    const read = storage.read.bind(storage);
    jest.spyOn(storage, 'read').mockImplementation(async (type, id) => {
        if (failOutboxRead && type === 'modern-outbox') { failOutboxRead = false; throw new Error('simulated post-commit local read failure'); }
        return read(type, id);
    });

    const clientId = await conversation.sendWithReceipt('committed before dispatch failure');
    expect(clientId).toBeTruthy();
    expect(encryptions).toBe(1);
    expect(transport.sent).toHaveLength(0);
    expect(JSON.parse(new TextDecoder().decode((await read('modern-outbox', room))!))[0])
        .toMatchObject({ clientId, senderOrigin: { version: 1, basis: 'durable-commit' } });
    await conversation.close();
});

it('retries the committed envelope after restart when relay submission failed', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const interruptedTransport = fakeTransport(false, 1);
    const first = new ModernConversation(storage, loader, interruptedTransport.transport);
    await first.connect(room, key(9), remoteAddress, await remoteCommitment());
    const clientId = await first.sendWithReceipt('retry after restart');
    expect(interruptedTransport.sent).toHaveLength(0);
    const committed = JSON.parse(new TextDecoder().decode((await storage.read('modern-outbox', room))!))[0];
    expect(committed).toMatchObject({ clientId, senderOrigin: { version: 1, basis: 'durable-commit' } });
    await first.close();

    const restoredTransport = fakeTransport();
    const restarted = new ModernConversation(storage, loader, restoredTransport.transport);
    await restarted.connect(room, key(9), remoteAddress, await remoteCommitment());
    await restarted.retryPending();
    expect(restoredTransport.sent).toEqual([committed.envelope]);
    expect(encryptions).toBe(1);
    expect(JSON.parse(new TextDecoder().decode((await storage.read('modern-outbox', room))!))[0].senderOrigin)
        .toEqual({ version: 1, basis: 'durable-commit' });
    await restarted.close();
});

it('restores legacy pending envelopes without inventing origin metadata', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const firstTransport = fakeTransport();
    const first = new ModernConversation(storage, loader, firstTransport.transport);
    await first.connect(room, key(9), remoteAddress, await remoteCommitment());
    await first.sendWithReceipt('legacy compatible');
    const originalEnvelope = firstTransport.sent[0];
    const pending = JSON.parse(new TextDecoder().decode((await storage.read('modern-outbox', room))!)) as Array<Record<string, unknown>>;
    delete pending[0].senderOrigin;
    await storage.write('modern-outbox', room, new TextEncoder().encode(JSON.stringify(pending)).buffer as ArrayBuffer);
    await first.close();

    const restartedTransport = fakeTransport();
    const restarted = new ModernConversation(storage, loader, restartedTransport.transport);
    const later = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000);
    await restarted.connect(room, key(9), remoteAddress, await remoteCommitment());
    await restarted.retryPending();
    expect(restartedTransport.sent).toEqual([originalEnvelope]);
    expect(encryptions).toBe(1);
    const restored = JSON.parse(new TextDecoder().decode((await storage.read('modern-outbox', room))!));
    expect(restored[0]).not.toHaveProperty('senderOrigin');
    await restarted.close();
    later.mockRestore();
});

it('accepts the peer first-message pre-key after joining without creating a competing outbound session', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const storage = new Storage();
    const transport = fakeTransport();
    const received: string[] = [];
    const conversation = new ModernConversation(storage, loader, transport.transport);
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), messageAcceptance(storage, received));
    expect(outboundSessionCreations).toBe(0);
    expect(claimVodozemacOneTimeKey).not.toHaveBeenCalled();

    const envelope: EncryptedEnvelope = {
        version: 2,
        strategy: 'vodozemac-olm-v1',
        data: { version: 1, olmMessage: JSON.stringify({ version: 1, message_type: 0, ciphertext: 'opaque' }) },
    };
    const accepted = await (conversation as unknown as { receive: (value: EncryptedEnvelope, sender: string) => Promise<boolean> }).receive(envelope, remoteAddress);
    expect(accepted).toBe(true);
    expect(inboundSessionCreations).toBe(1);
    expect(sessionDecryptions).toBe(0);
    expect(received).toEqual(['android first message']);
    await conversation.close();
});

it('creates the browser outbound session only when the browser sends first', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const transport = fakeTransport();
    const conversation = new ModernConversation(storage, loader, transport.transport);
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment());
    expect(outboundSessionCreations).toBe(0);
    expect(claimVodozemacOneTimeKey).not.toHaveBeenCalled();
    await conversation.send('browser first message');
    expect(outboundSessionCreations).toBe(1);
    expect(claimVodozemacOneTimeKey).toHaveBeenCalledTimes(1);
    expect(transport.sent).toHaveLength(1);
    const audit = JSON.parse(new TextDecoder().decode((await storage.read('conversation-session-audit', room))!));
    expect(audit).toMatchObject({ classification: 'active-established', direction: 'outbound', origin: 'first-message' });
    await conversation.close();
});

it('sends a signed encrypted join introduction from authenticated invitation capabilities without peer feature hints', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const transport = fakeTransport(false, 0, false, true);
    let conversation!: ModernConversation;
    transport.setBeforeSubmitReturns(async (relayId) => conversation.acceptDelivery(relayId));
    conversation = new ModernConversation(storage, loader, transport.transport);
    const compareAndSwap = jest.spyOn(storage, 'compareAndSwapRecords');
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), undefined, undefined, undefined, { sendJoinIntroduction: true, invitation: await signedInvitation() });

    expect(compareAndSwap.mock.calls.some(([updates]) =>
        ['vodozemac-account', 'vodozemac-session', 'conversation-join-introduction', 'conversation-protocol', 'conversation-session-audit']
            .every((type) => updates.some((item) => item.recordType === type)))).toBe(true);
    expect(transport.sent).toHaveLength(1);
    expect(outboundSessionCreations).toBe(1);
    expect(claimVodozemacOneTimeKey).toHaveBeenCalledTimes(1);
    expect(await storage.read('modern-outbox', room)).toBeUndefined();
    expect(JSON.parse(new TextDecoder().decode((await storage.read('conversation-session-audit', room))!)))
        .toMatchObject({ classification: 'active-established', direction: 'outbound', origin: 'join' });
    const intro = JSON.parse(new TextDecoder().decode((await storage.read('conversation-join-introduction', room))!));
    expect(intro).toMatchObject({ version: 1, recipientAddress: remoteAddress, recipientIdentityCommitment: await remoteCommitment() });
    expect(intro).toMatchObject({ clientId: expect.any(String), senderOrigin: { version: 1, basis: 'durable-commit' } });
    expect(intro).toMatchObject({ state: 'ESTABLISHED', relayId: 'relay-1' });
    expect(intro.envelope).toEqual(transport.sent[0]);
    await conversation.close();
});

it('rejects a forged or room-mismatched signed invitation before claiming an OTK', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const storage = new Storage();
    const forged = { ...(await signedInvitation()), signature: 'A'.repeat(86) };
    const conversation = new ModernConversation(storage, loader, fakeTransport(false).transport);
    await expect(conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), undefined, undefined, undefined,
        { sendJoinIntroduction: true, invitation: forged })).rejects.toThrow(/signed invitation|identity/i);
    expect(claimVodozemacOneTimeKey).not.toHaveBeenCalled();
    expect(await storage.read('vodozemac-session', room)).toBeUndefined();
    expect(JSON.parse(new TextDecoder().decode((await storage.read('conversation-join-introduction', room))!)).state).toBe('FAILED_OR_UNSUPPORTED');
    await conversation.close();

    const second = new ModernConversation(new Storage(), loader, fakeTransport(false).transport);
    const mismatched = { ...(await signedInvitation()), roomId: localAddress };
    await expect(second.connect(room, key(9), remoteAddress, await remoteCommitment(), undefined, undefined, undefined,
        { sendJoinIntroduction: true, invitation: mismatched })).rejects.toThrow(/signed invitation/i);
    expect(claimVodozemacOneTimeKey).not.toHaveBeenCalled();
    await second.close();
});

it('rejects signed capability downgrade and expired invitations before claiming an OTK', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const downgraded = await signedInvitation({ capabilities: ['join-introduction-v1'] });
    const downgradeConversation = new ModernConversation(new Storage(), loader, fakeTransport(false).transport);
    await expect(downgradeConversation.connect(room, key(9), remoteAddress, await remoteCommitment(), undefined, undefined, undefined,
        { sendJoinIntroduction: true, invitation: downgraded })).rejects.toThrow(/signed invitation|Saved join introduction is invalid/i);
    expect(claimVodozemacOneTimeKey).not.toHaveBeenCalled();
    await downgradeConversation.close();

    const expired = await signedInvitation({ createdAt: Date.now() - 60_000, expiresAt: Date.now() - 1 });
    const expiredConversation = new ModernConversation(new Storage(), loader, fakeTransport(false).transport);
    await expect(expiredConversation.connect(room, key(9), remoteAddress, await remoteCommitment(), undefined, undefined, undefined,
        { sendJoinIntroduction: true, invitation: expired })).rejects.toThrow(/signed invitation/i);
    expect(claimVodozemacOneTimeKey).not.toHaveBeenCalled();
    await expiredConversation.close();
});

it('keeps legacy peers on the existing first-message route when they do not advertise introductions', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const storage = new Storage();
    const transport = fakeTransport(false);
    const conversation = new ModernConversation(storage, loader, transport.transport);
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), undefined, undefined, undefined, { sendJoinIntroduction: true });

    expect(transport.sent).toHaveLength(0);
    expect(outboundSessionCreations).toBe(0);
    expect(claimVodozemacOneTimeKey).not.toHaveBeenCalled();
    expect(JSON.parse(new TextDecoder().decode((await storage.read('conversation-join-introduction', room))!)))
        .toMatchObject({ version: 1, recipientAddress: remoteAddress });
    await conversation.close();
});

it('accepts an authenticated join introduction without creating a chat message or trust state', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const storage = new Storage();
    const conversation = new ModernConversation(storage, loader, fakeTransport().transport);
    const onMessage = jest.fn(async (_text: string, _id: string) => ({ updates: [] }));
    await conversation.connect(room, key(9), undefined, undefined, onMessage);
    decryptedBytes = await signedJoinIntroductionPlaintext();
    const envelope: EncryptedEnvelope = {
        version: 2,
        strategy: 'vodozemac-olm-v1',
        data: { version: 1, olmMessage: JSON.stringify({ version: 1, message_type: 0, ciphertext: 'opaque-introduction' }) },
    };

    await expect(receiveFirstMessage(conversation, envelope, remoteAddress)).resolves.toBe(true);
    expect(onMessage).not.toHaveBeenCalled();
    expect(await conversation.getContact()).toMatchObject({ contactId: remoteAddress, verification: 'unverified', changeStatus: 'unchanged' });
    expect(JSON.parse(new TextDecoder().decode((await storage.read('conversation-protocol', room))!))).toMatchObject({ remoteAddress });
    expect(JSON.parse(new TextDecoder().decode((await storage.read('conversation-join-introduction-seen', room))!))).toEqual({
        version: 1, eventId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    });

    decryptedBytes = await signedJoinIntroductionPlaintext();
    const replayEnvelope: EncryptedEnvelope = {
        ...envelope,
        data: { version: 1, olmMessage: JSON.stringify({ version: 1, message_type: 1, ciphertext: 'same-event-new-envelope' }) },
    };
    await expect(receiveFirstMessage(conversation, replayEnvelope, remoteAddress)).resolves.toBe(true);
    expect(onMessage).not.toHaveBeenCalled();
    await conversation.close();
});

it('rejects a signed introduction for another conversation without learning its route', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const storage = new Storage();
    const conversation = new ModernConversation(storage, loader, fakeTransport().transport);
    const onMessage = jest.fn(async (_text: string, _id: string) => ({ updates: [] }));
    await conversation.connect(room, key(9), undefined, undefined, onMessage);
    decryptedBytes = await signedJoinIntroductionPlaintext({ conversationId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' });
    const envelope: EncryptedEnvelope = {
        version: 2,
        strategy: 'vodozemac-olm-v1',
        data: { version: 1, olmMessage: JSON.stringify({ version: 1, message_type: 0, ciphertext: 'wrong-conversation' }) },
    };

    await expect(receiveDecision(conversation, envelope, remoteAddress)).resolves.toEqual({ outcome: 'permanent-rejection', reasonClass: 'authenticated-invalid' });
    expect(onMessage).not.toHaveBeenCalled();
    expect(await conversation.getContact()).toBeUndefined();
    expect(JSON.parse(new TextDecoder().decode((await storage.read('conversation-protocol', room))!)).remoteAddress).toBeUndefined();
    expect(await storage.read('modern-seen', room)).toBeUndefined();
    await conversation.close();
});

it('establishes the first B-to-A message session after both contacts verify', async () => {
    const pair = await verifiedPeerPair();
    expect(outboundSessionCreations).toBe(0);
    expect(inboundSessionCreations).toBe(0);

    await pair.bob.sendWithReceipt('first message from B');
    expect(outboundSessionCreations).toBe(1);
    expect(pair.bobTransport.sent).toHaveLength(1);
    await expect(receiveFirstMessage(pair.alice, pair.bobTransport.sent[0], remoteAddress)).resolves.toBe(true);
    expect(inboundSessionCreations).toBe(1);
    expect(pair.aliceMessages).toEqual(['android first message']);
    expect(sessionDecryptions).toBe(0);

    await pair.alice.close();
    await pair.bob.close();
});

it('establishes the first A-to-B message session after both contacts verify', async () => {
    const pair = await verifiedPeerPair();
    expect(outboundSessionCreations).toBe(0);
    expect(inboundSessionCreations).toBe(0);

    await pair.alice.sendWithReceipt('first message from A');
    expect(outboundSessionCreations).toBe(1);
    expect(pair.aliceTransport.sent).toHaveLength(1);
    await expect(receiveFirstMessage(pair.bob, pair.aliceTransport.sent[0], localAddress)).resolves.toBe(true);
    expect(inboundSessionCreations).toBe(1);
    expect(pair.bobMessages).toEqual(['android first message']);
    expect(sessionDecryptions).toBe(0);

    await pair.alice.close();
    await pair.bob.close();
});

it('initializes authenticated call support after messaging established the session', async () => {
    const pair = await verifiedPeerPair();
    await expect(pair.alice.createAuthenticatedCallComposition()).rejects.toThrow('secure message before starting a call');
    expect(outboundSessionCreations).toBe(0);

    await pair.bob.sendWithReceipt('establish session for call support');
    await expect(receiveFirstMessage(pair.alice, pair.bobTransport.sent[0], remoteAddress)).resolves.toBe(true);
    const callComposition = await pair.alice.createAuthenticatedCallComposition();
    expect(callComposition.signalTransport).toBeInstanceOf(AuthenticatedCallSignalTransport);
    expect(outboundSessionCreations).toBe(1);

    await pair.alice.close();
    await pair.bob.close();
});

it('preserves an existing established conversation session and decrypts after the audit migration', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const initialTransport = fakeTransport();
    const initial = new ModernConversation(storage, loader, initialTransport.transport);
    await initial.connect(room, key(9), remoteAddress, await remoteCommitment());
    await initial.send('establish the existing session');
    await initial.acceptDelivery('relay-1');
    await initial.close();

    // Simulate a pre-migration persisted session record with durable message evidence.
    await storage.delete('conversation-session-audit', room);
    await storage.write('product-messages', room, new TextEncoder().encode(JSON.stringify([
        { id: 'sent-1', sender: 'self', text: 'previous encrypted message', type: 'sent', timestamp: '2026-09-24T00:00:00.000Z', delivery: 'accepted' },
    ])).buffer as ArrayBuffer);
    const received: string[] = [];
    const restored = new ModernConversation(storage, loader, fakeTransport().transport);
    await restored.connect(room, key(9), remoteAddress, await remoteCommitment(), messageAcceptance(storage, received));
    const envelope: EncryptedEnvelope = {
        version: 2,
        strategy: 'vodozemac-olm-v1',
        data: { version: 1, olmMessage: JSON.stringify({ version: 1, message_type: 1, ciphertext: 'opaque' }) },
    };
    const accepted = await (restored as unknown as { receive: (value: EncryptedEnvelope, sender: string) => Promise<boolean> }).receive(envelope, remoteAddress);
    expect(accepted).toBe(true);
    expect(sessionDecryptions).toBe(1);
    expect(received).toEqual(['restored established message']);
    expect(JSON.parse(new TextDecoder().decode((await storage.read('conversation-session-audit', room))!)))
        .toMatchObject({ classification: 'session-with-message-history' });
    await restored.close();
});

it('restores missing contact and route state after an existing session authenticates a message', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const initial = new ModernConversation(storage, loader, fakeTransport().transport);
    await initial.connect(room, key(9), remoteAddress, await remoteCommitment());
    await initial.verifyContact(true);
    await initial.send('persist an established session');
    await initial.close();

    // Model an older/raced descriptor that retained the encrypted session but
    // lost its peer route and registry entry.
    const mode = JSON.parse(new TextDecoder().decode((await storage.read('conversation-protocol', room))!));
    delete mode.remoteAddress;
    await storage.write('conversation-protocol', room, new TextEncoder().encode(JSON.stringify(mode)).buffer as ArrayBuffer);
    await storage.delete('contact-identity', remoteAddress);

    const received: string[] = [];
    const onContactChange = jest.fn();
    const restored = new ModernConversation(storage, loader, fakeTransport().transport);
    await restored.connect(room, key(9), undefined, undefined, messageAcceptance(storage, received), onContactChange);
    decryptedBytes = new Uint8Array([1, 1, ...new TextEncoder().encode('authenticated peer message')]);
    const envelope: EncryptedEnvelope = {
        version: 2,
        strategy: 'vodozemac-olm-v1',
        data: { version: 1, olmMessage: JSON.stringify({ version: 1, message_type: 1, ciphertext: 'authenticated' }) },
    };

    await expect(receiveFirstMessage(restored, envelope, remoteAddress)).resolves.toBe(true);
    expect(received).toEqual(['authenticated peer message']);
    expect(await restored.getContact()).toMatchObject({ contactId: remoteAddress, verification: 'unverified', changeStatus: 'unchanged' });
    expect(onContactChange).toHaveBeenLastCalledWith(expect.objectContaining({ contactId: remoteAddress, verification: 'unverified' }));
    expect(JSON.parse(new TextDecoder().decode((await storage.read('conversation-protocol', room))!))).toMatchObject({ remoteAddress });

    // The normal explicit verification action is available after repair; no
    // trust state is created automatically by receiving the message.
    await restored.verifyContact(true);
    await expect(restored.sendWithReceipt('reply after explicit verification')).resolves.toBeDefined();
    await restored.close();
});

it('does not create contact state when an authenticated session sender conflicts with the saved identity commitment', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const initial = new ModernConversation(storage, loader, fakeTransport().transport);
    await initial.connect(room, key(9), remoteAddress, await remoteCommitment());
    await initial.verifyContact(true);
    await initial.send('persist an established session');
    await initial.close();

    const mode = JSON.parse(new TextDecoder().decode((await storage.read('conversation-protocol', room))!));
    delete mode.remoteAddress;
    await storage.write('conversation-protocol', room, new TextEncoder().encode(JSON.stringify(mode)).buffer as ArrayBuffer);
    await storage.delete('contact-identity', remoteAddress);

    const onMessage = jest.fn(async (_text: string, _id: string) => ({ updates: [] }));
    const onContactChange = jest.fn();
    const restored = new ModernConversation(storage, loader, fakeTransport().transport);
    await restored.connect(room, key(9), undefined, '0'.repeat(43), onMessage, onContactChange);
    decryptedBytes = new Uint8Array([1, 1, ...new TextEncoder().encode('authenticated peer message')]);
    const envelope: EncryptedEnvelope = {
        version: 2,
        strategy: 'vodozemac-olm-v1',
        data: { version: 1, olmMessage: JSON.stringify({ version: 1, message_type: 1, ciphertext: 'authenticated' }) },
    };

    await expect(receiveFirstMessage(restored, envelope, remoteAddress)).rejects.toThrow('does not match the saved invitation');
    expect(onMessage).not.toHaveBeenCalled();
    expect(onContactChange).not.toHaveBeenCalled();
    expect(await restored.getContact()).toBeUndefined();
    expect(JSON.parse(new TextDecoder().decode((await storage.read('conversation-protocol', room))!)).remoteAddress).toBeUndefined();
    expect(await storage.read('modern-seen', room)).toBeUndefined();
    await restored.close();
});

it('does not create contact state when the restored session rejects an incoming sender message', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const initial = new ModernConversation(storage, loader, fakeTransport().transport);
    await initial.connect(room, key(9), remoteAddress, await remoteCommitment());
    await initial.verifyContact(true);
    await initial.send('persist an established session');
    await initial.close();

    const mode = JSON.parse(new TextDecoder().decode((await storage.read('conversation-protocol', room))!));
    delete mode.remoteAddress;
    await storage.write('conversation-protocol', room, new TextEncoder().encode(JSON.stringify(mode)).buffer as ArrayBuffer);
    await storage.delete('contact-identity', remoteAddress);

    const onMessage = jest.fn(async (_text: string, _id: string) => ({ updates: [] }));
    const onContactChange = jest.fn();
    const restored = new ModernConversation(storage, loader, fakeTransport().transport);
    await restored.connect(room, key(9), undefined, undefined, onMessage, onContactChange);
    // Wrong inner version/channel causes the session authentication boundary
    // to reject before identity lookup or route repair can run.
    decryptedBytes = new Uint8Array([9, 9, ...new TextEncoder().encode('untrusted')]);
    const envelope: EncryptedEnvelope = {
        version: 2,
        strategy: 'vodozemac-olm-v1',
        data: { version: 1, olmMessage: JSON.stringify({ version: 1, message_type: 1, ciphertext: 'invalid' }) },
    };

    await expect(receiveFirstMessage(restored, envelope, remoteAddress)).rejects.toThrow();
    expect(onMessage).not.toHaveBeenCalled();
    expect(onContactChange).not.toHaveBeenCalled();
    expect(await restored.getContact()).toBeUndefined();
    expect(JSON.parse(new TextDecoder().decode((await storage.read('conversation-protocol', room))!)).remoteAddress).toBeUndefined();
    expect(await storage.read('modern-seen', room)).toBeUndefined();
    await restored.close();
});

it('keeps an unclassified legacy session when history evidence is absent', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const storage = new Storage();
    await storage.write('conversation-protocol', room, new TextEncoder().encode(JSON.stringify({
        version: 1, mode: 'modern', sessionId: 'session-test', localAddress, remoteAddress, routingProof: 'r'.repeat(43),
    })).buffer as ArrayBuffer);
    await storage.write('vodozemac-session', room, new Uint8Array([9]).buffer);
    const transport = fakeTransport();
    const conversation = new ModernConversation(storage, loader, transport.transport);
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment());
    expect(await storage.read('vodozemac-session', room)).toBeDefined();
    expect(JSON.parse(new TextDecoder().decode((await storage.read('conversation-session-audit', room))!)))
        .toMatchObject({ classification: 'legacy-unclassified' });
    await conversation.close();
});

it('opens an orphaned conversation read-only without deleting trust or history', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const storage = new Storage();
    const mode = { version: 1, mode: 'modern', sessionId: 'session-test', localAddress, remoteAddress, routingProof: 'r'.repeat(43) };
    const history = [{ id: 'prior', text: 'saved locally' }];
    await storage.write('conversation-protocol', room, new TextEncoder().encode(JSON.stringify(mode)).buffer as ArrayBuffer);
    await storage.write('product-messages', room, new TextEncoder().encode(JSON.stringify(history)).buffer as ArrayBuffer);
    const transport = fakeTransport();
    const conversation = new ModernConversation(storage, loader, transport.transport);
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment());
    expect(conversation.getSessionHealth()).toBe('unhealthy');
    expect(conversation.hasEstablishedSession()).toBe(false);
    await expect(conversation.prepareVerifiedSessionRenewal(true)).rejects.toThrow('not verified');
    await expect(conversation.send('blocked')).rejects.toThrow('verified renewal');
    await expect(conversation.createAuthenticatedCallComposition()).rejects.toThrow('verified renewal');
    expect(await storage.read('conversation-protocol', room)).toEqual(new TextEncoder().encode(JSON.stringify(mode)).buffer);
    expect(await storage.read('product-messages', room)).toEqual(new TextEncoder().encode(JSON.stringify(history)).buffer);
    expect(outboundSessionCreations).toBe(0);
    await conversation.verifyContact(true);
    await expect(conversation.prepareVerifiedSessionRenewal(false)).rejects.toThrow('explicit');
    await conversation.prepareVerifiedSessionRenewal(true);
    expect(conversation.getSessionHealth()).toBe('renewal-pending');
    expect(JSON.parse(new TextDecoder().decode((await storage.read('conversation-protocol', room))!)).sessionId).toBeUndefined();
    expect(await storage.read('product-messages', room)).toEqual(new TextEncoder().encode(JSON.stringify(history)).buffer);
    expect(outboundSessionCreations).toBe(0);
    const receipt = await conversation.sendWithReceipt('verified renewal message');
    expect(receipt).toBeTruthy();
    expect(transport.sent).toHaveLength(1);
    expect(conversation.getSessionHealth()).toBe('renewal-pending');
    await conversation.acceptDelivery('relay-1');
    expect(conversation.getSessionHealth()).toBe('healthy');
    expect(await storage.read('product-messages', room)).toEqual(new TextEncoder().encode(JSON.stringify(history)).buffer);
    await conversation.close();
});

it('retires only a session explicitly proven unused and created outbound during join', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const storage = new Storage();
    await storage.write('conversation-protocol', room, new TextEncoder().encode(JSON.stringify({
        version: 1, mode: 'modern', sessionId: 'session-test', localAddress, remoteAddress, routingProof: 'r'.repeat(43),
    })).buffer as ArrayBuffer);
    await storage.write('vodozemac-session', room, new Uint8Array([9]).buffer);
    await storage.write('conversation-session-audit', room, new TextEncoder().encode(JSON.stringify({
        version: 1, classification: 'unused-outbound', direction: 'outbound', origin: 'join',
    })).buffer as ArrayBuffer);
    const conversation = new ModernConversation(storage, loader, fakeTransport().transport);
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment());
    expect(await storage.read('vodozemac-session', room)).toBeUndefined();
    expect(outboundSessionCreations).toBe(0);
    expect(JSON.parse(new TextDecoder().decode((await storage.read('conversation-protocol', room))!)).sessionId).toBeUndefined();
    await conversation.close();
});

it('does not retry queued envelopes after durable future-epoch suspension', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const transport = fakeTransport();
    const conversation = new ModernConversation(storage, loader, transport.transport);
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment());
    try {
        await conversation.send('queued message');
        const state = (await conversation.getDeviceLifecycleState())!;
        await new SecureStorageDeviceLifecyclePersistence(storage).suspendTrust(state.list.identityReference, state.list.epoch + 1, 'a'.repeat(64));
        const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
        try { await conversation.retryPending(); } finally { now.mockRestore(); }
        expect(transport.sent).toHaveLength(1);
        await expect(conversation.send('must not send')).rejects.toThrow();
    } finally { await conversation.close(); }
});

it('does not republish possibly claimed one-time keys after an uncertain publication response', async () => {
    jest.mocked(publishVodozemacBundle).mockRejectedValueOnce(new Error('network disconnected'));
    const storage = new Storage();
    const first = new ModernConversation(storage, loader, fakeTransport().transport);
    await expect(first.connect(room, key(9))).rejects.toThrow('network disconnected');
    const second = new ModernConversation(storage, loader, fakeTransport().transport);
    await expect(second.connect(room, key(9))).rejects.toThrow('uncertain outcome');
    expect(publishVodozemacBundle).toHaveBeenCalledTimes(1);
});

// Updated deliberately for M1c review mode (owner decision): a changed key no longer stops the
// chat from opening, but it is recorded as pending, verification is cleared and content is blocked.
it('opens a restored session in review mode when its pinned contact identity changes', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const first = new ModernConversation(storage, loader, fakeTransport().transport);
    await first.connect(room, key(9), remoteAddress, await remoteCommitment());
    await first.close();

    jest.mocked(fetchVodozemacBundle).mockResolvedValue({
        ...bundle, identity: { ...bundle.identity, curve25519: key(8) },
    });
    const restored = new ModernConversation(storage, loader, fakeTransport().transport);
    const details = await restored.connect(room, key(9), remoteAddress, await remoteCommitment());
    expect(details.contact).toEqual(expect.objectContaining({ changeStatus: 'changed-pending-review', verification: 'unverified' }));
    expect(details.contact?.pendingIdentity?.identityId).not.toBe(details.contact?.identityId);
    await expect(restored.sendWithReceipt('blocked while the number change is pending')).rejects.toThrow();
    await expect(restored.fileTransferBinding(true)).rejects.toThrow();
    await expect(restored.createAuthenticatedCallComposition()).rejects.toThrow();
    await restored.close(false);
});

it('keeps a fallback tab lease for the conversation lifetime and releases it on close', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const values = new Map<string, string>();
    const localStorage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) };
    const previousWindow = (globalThis as typeof globalThis & { window?: unknown }).window;
    const previousStorage = (globalThis as typeof globalThis & { localStorage?: unknown }).localStorage;
    Object.assign(globalThis, { window: { btoa: (value: string) => Buffer.from(value, 'binary').toString('base64'), atob: (value: string) => Buffer.from(value, 'base64').toString('binary') }, localStorage });
    try {
        const first = new ModernConversation(new Storage(), loader, fakeTransport().transport);
        await first.connect(room, key(9));
        const second = new ModernConversation(new Storage(), loader, fakeTransport().transport);
        await expect(second.connect(room, key(9))).rejects.toThrow('active in another tab');
        await first.close();
        await expect(second.connect(room, key(9))).resolves.toBeDefined();
        await second.close();
    } finally {
        Object.assign(globalThis, { window: previousWindow, localStorage: previousStorage });
    }
}, 20_000);

it('does not lock a shared vault when switching saved conversations', async () => {
    const storage = new Storage();
    const lock = jest.spyOn(storage, 'lock');
    const first = new ModernConversation(storage, loader, fakeTransport().transport);
    await first.close(false);
    expect(lock).not.toHaveBeenCalled();
    const second = new ModernConversation(storage, loader, fakeTransport().transport);
    await second.close();
    expect(lock).toHaveBeenCalledTimes(1);
});

it('exposes authenticated call composition only after verification and session establishment', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const transport = fakeTransport();
    const conversation = new ModernConversation(storage, loader, transport.transport);
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment());
    await expect(conversation.createAuthenticatedCallComposition()).rejects.toThrow('Verify this contact');
    await seedVerifiedContact(storage, remoteAddress);
    await conversation.verifyContact(true);
    expect(outboundSessionCreations).toBe(0);
    await expect(conversation.createAuthenticatedCallComposition()).rejects.toThrow('secure message before starting a call');
    expect(outboundSessionCreations).toBe(0);
    await conversation.sendWithReceipt('establish session before calling');
    const composition = await conversation.createAuthenticatedCallComposition();
    expect(composition.signalTransport).toBeInstanceOf(AuthenticatedCallSignalTransport);
    expect(composition.service).toBeDefined();
    expect(outboundSessionCreations).toBe(1);
    const call = await composition.invite();
    expect(call.state).toBe('inviting');
    await conversation.close();
});

it('rejects a server-substituted first-contact bundle that does not match the invitation identity commitment', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue({ ...bundle, identity: { curve25519: key(8), ed25519: key(9) } });
    const conversation = new ModernConversation(new Storage(), loader, fakeTransport().transport);
    await expect(conversation.connect(room, key(9), remoteAddress, await remoteCommitment())).rejects.toThrow('identity commitment');
    await conversation.close();
});

it('cached call composition denies local unverify without mutating verification during gate checks', async () => {
    const pair = await verifiedPeerPair();
    await pair.bob.sendWithReceipt('establish session');
    await receiveFirstMessage(pair.alice, pair.bobTransport.sent[0], remoteAddress);
    const composition = await pair.alice.createAuthenticatedCallComposition();
    await expect(composition.assertVerifiedContact?.()).resolves.toBeUndefined();
    await pair.alice.unverifyContact();
    expect((await pair.alice.getContact())?.verification).toBe('unverified');
    await expect(pair.alice.createAuthenticatedCallComposition()).rejects.toThrow('Verify');
    await expect(composition.invite()).rejects.toThrow('Verification');
    expect((await pair.alice.getContact())?.verification).toBe('unverified');
    await pair.alice.close(); await pair.bob.close();
});

// Regression (1-in-3 call-wake E2E, "Incoming call is unavailable"): a message-triggered refresh finished while a call
// was live and swapped the composition, so later signals and the Accept went to one that never saw the call.
it('a session-binding refresh keeps the composition while it holds a live call, and replaces it after', async () => {
    const pair = await verifiedPeerPair();
    try {
        await pair.bob.sendWithReceipt('establish session');
        await receiveFirstMessage(pair.alice, pair.bobTransport.sent[0], remoteAddress);
        const first = await pair.alice.createAuthenticatedCallComposition();
        const call = await first.invite('audio', { keepRingingIfUndelivered: true });
        expect(first.repository.hasLiveCall()).toBe(true);
        await expect(pair.alice.createAuthenticatedCallComposition(true)).resolves.toBe(first);
        await first.cancel(call.callId).catch(() => first.terminateLocally(call.callId));
        expect(first.repository.hasLiveCall()).toBe(false);
        await expect(pair.alice.createAuthenticatedCallComposition(true)).resolves.not.toBe(first);
    } finally { await pair.alice.close(); await pair.bob.close(); }
});

// Invariant: calls and file transfer require a verified, unchanged identity. Receiving
// is file transfer too, so the receive workflow asks for verified authority (P0-1).
it('file authority requires explicit unchanged verification; reset denies new files and opening received files', async () => {
    const pair = await verifiedPeerPair();
    try {
        const binding = await pair.alice.fileTransferBinding(true);
        expect(binding.senderParticipantId).toBe(localAddress); expect(binding.recipientParticipantId).toBe(remoteAddress);
        expect(binding.recipientIdentityReference).toBe((await pair.alice.getContact())!.identityId);
        await pair.alice.unverifyContact();
        await expect(pair.alice.fileTransferBinding(true)).rejects.toThrow('Verified unchanged');
        // Pinned-only authority still exists for non-file callers, but no file path may use it.
        await expect(pair.alice.fileTransferBinding(false)).resolves.toEqual(binding);
        await pair.alice.verifyContact(true); await expect(pair.alice.fileTransferBinding(true)).resolves.toEqual(binding);
    } finally { await pair.alice.close(); await pair.bob.close(); }
});

// M3a: a local re-check never calls the server, and still refuses an unchecked contact.
it('file authority without refresh reads only the local contact record', async () => {
    const pair = await verifiedPeerPair();
    try {
        const calls = jest.mocked(fetchVodozemacBundle).mock.calls.length;
        await expect(pair.alice.fileTransferBinding(true, false)).resolves.toEqual(expect.objectContaining({ recipientParticipantId: remoteAddress }));
        expect(jest.mocked(fetchVodozemacBundle).mock.calls.length).toBe(calls);
        await pair.alice.unverifyContact();
        await expect(pair.alice.fileTransferBinding(true, false)).rejects.toThrow('Verified unchanged');
    } finally { await pair.alice.close(); await pair.bob.close(); }
});

it('V2 reference publication uses protected verification CAS and reset denies re-publication', async () => {
    const pair = await verifiedPeerPair();
    try {
        const { serializeFileReference, b64, FILE_LIMITS } = await import('../files/protocol');
        const binding = await pair.alice.fileTransferBinding(true); const createdAt = Date.now();
        const reference = serializeFileReference({ version: 2, context: { ...binding, transferId: crypto.randomUUID(), fileSize: 1, chunkSize: FILE_LIMITS.MAX_CHUNK_SIZE, chunkCount: 1 }, key: b64(new Uint8Array(32)), createdAt, expiresAt: createdAt + FILE_LIMITS.TRANSFER_EXPIRY });
        await expect(pair.alice.sendWithReceipt(reference)).resolves.toEqual(expect.any(String));
        await pair.alice.unverifyContact(); const before = pair.aliceTransport.sent.length;
        await expect(pair.alice.sendWithReceipt(reference)).rejects.toThrow('Verified unchanged'); expect(pair.aliceTransport.sent).toHaveLength(before);
    } finally { await pair.alice.close(); await pair.bob.close(); }
});

// P1-5. Invariant: file transfer requires a verified, unchanged identity. A file reference
// queued while verified must not leave on retry after Mark unverified; text keeps flowing.
it('outbox retry holds a queued file reference after verification reset and sends it only after re-verification', async () => {
    const pair = await verifiedPeerPair(1);
    try {
        const { serializeFileReference, b64, FILE_LIMITS } = await import('../files/protocol');
        const binding = await pair.alice.fileTransferBinding(true); const createdAt = Date.now();
        const reference = serializeFileReference({ version: 2, context: { ...binding, transferId: crypto.randomUUID(), fileSize: 1, chunkSize: FILE_LIMITS.MAX_CHUNK_SIZE, chunkCount: 1 }, key: b64(new Uint8Array(32)), createdAt, expiresAt: createdAt + FILE_LIMITS.TRANSFER_EXPIRY });
        await pair.alice.sendWithReceipt(reference).catch(() => undefined);
        expect(pair.aliceTransport.sent).toHaveLength(0);
        await pair.alice.unverifyContact();
        await pair.alice.sendWithReceipt('text still flows while unverified');
        const afterText = pair.aliceTransport.sent.length;
        expect(afterText).toBe(1);
        await pair.alice.retryPending();
        expect(pair.aliceTransport.sent).toHaveLength(afterText);
        await pair.alice.verifyContact(true);
        await pair.alice.retryPending();
        expect(pair.aliceTransport.sent).toHaveLength(afterText + 1);
    } finally { await pair.alice.close(); await pair.bob.close(); }
});

it('wraps negotiated outbound text with stable room and identity bindings while preserving the legacy peer path', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const transport = fakeTransport(false, 0, true);
    const conversation = new ModernConversation(storage, loader, transport.transport);
    const own = await conversation.connect(room, key(9), remoteAddress, await remoteCommitment());
    await seedVerifiedContact(storage, remoteAddress);
    await conversation.verifyContact(true);
    await conversation.sendWithReceipt('room-bound hello');
    const frame = encryptedPlaintexts[0];
    expect(frame.slice(0, 2)).toEqual(new Uint8Array([1, 1]));
    const decoded = decodeRoomMessage(frame.slice(2), {
        roomId: room, senderIdentityReference: own.ownFingerprint,
        recipientIdentityReference: (await conversation.getContact())!.identityId,
    });
    expect(decoded.version).toBe('room-message-v1');
    await expect(readRoomMessageVersionFloor(storage, room, (await conversation.getContact())!.identityId)).resolves.toBe(0);
    expect(JSON.parse(new TextDecoder().decode((await storage.read('modern-outbox', room))!))[0].roomMessageVersion).toBe(1);
    if (decoded.version === 'room-message-v1') expect(new TextDecoder().decode(decoded.payload)).toBe('room-bound hello');
    await conversation.close();

    const legacyStorage = new Storage();
    const legacyTransport = fakeTransport();
    const legacy = new ModernConversation(legacyStorage, loader, legacyTransport.transport);
    await legacy.connect(room, key(9), remoteAddress, await remoteCommitment());
    await seedVerifiedContact(legacyStorage, remoteAddress);
    await legacy.verifyContact(true);
    await legacy.sendWithReceipt('legacy compatible');
    expect(new TextDecoder().decode(encryptedPlaintexts[1].slice(2))).toBe('legacy compatible');
    expect(JSON.parse(new TextDecoder().decode((await legacyStorage.read('modern-outbox', room))!))[0]).not.toHaveProperty('roomMessageVersion');
    await legacy.close();
});

it('keeps legacy outbox ciphertext off a room-message-v1-required transport', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const legacyTransport = fakeTransport();
    const legacy = new ModernConversation(storage, loader, legacyTransport.transport);
    await legacy.connect(room, key(9), remoteAddress, await remoteCommitment());
    await seedVerifiedContact(storage, remoteAddress);
    await legacy.verifyContact(true);
    await legacy.sendWithReceipt('legacy outbox item');
    await legacy.close(false);

    const strictTransport = fakeTransport(false, 0, false, true);
    const strict = new ModernConversation(storage, loader, strictTransport.transport);
    await strict.connect(room, key(9), remoteAddress, await remoteCommitment());
    expect(strictTransport.transport.activeTransport()?.requiresRoomMessageV1).toBe(true);
    await strict.retryPending();
    expect(strictTransport.sent).toHaveLength(0);
    await expect(strict.sendWithReceipt('must fail without peer room-message-v1 support')).rejects.toThrow('requires peer room-message-v1 support');
    expect(strictTransport.sent).toHaveLength(0);
    const outbox = JSON.parse(new TextDecoder().decode((await storage.read('modern-outbox', room))!));
    expect(outbox).toHaveLength(1);
    await strict.close(false);

    const v1Transport = fakeTransport(false, 0, true, true);
    const v1 = new ModernConversation(storage, loader, v1Transport.transport);
    const own = await v1.connect(room, key(9), remoteAddress, await remoteCommitment());
    await v1.sendWithReceipt('strict room-bound send');
    expect(v1Transport.sent).toHaveLength(1);
    const nextOutbox = JSON.parse(new TextDecoder().decode((await storage.read('modern-outbox', room))!));
    expect(nextOutbox).toHaveLength(2);
    expect(nextOutbox[1].roomMessageVersion).toBe(1);
    expect(decodeRoomMessage(encryptedPlaintexts[1].slice(2), {
        roomId: room, senderIdentityReference: own.ownFingerprint,
        recipientIdentityReference: (await v1.getContact())!.identityId,
    }).version).toBe('room-message-v1');
    await v1.close();
});

it('latches authenticated V1 per room and pinned identity, then sends V1 offline after reload despite stripped feature metadata', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const storage = new Storage();
    const transport = fakeTransport();
    const first = new ModernConversation(storage, loader, transport.transport);
    const own = await first.connect(room, key(9), remoteAddress, await remoteCommitment(), messageAcceptance(storage));
    await seedVerifiedContact(storage, remoteAddress);
    await first.verifyContact(true);
    const v1 = encodeRoomMessageV1({ roomId: room, senderIdentityReference: await remoteCommitment(),
        recipientIdentityReference: own.ownFingerprint, eventId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', kind: 'text',
        payload: new TextEncoder().encode('authenticated V1') });
    const envelope: EncryptedEnvelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: 0, ciphertext: 'opaque-latch-first' }) } };
    decryptedBytes = new Uint8Array([1, 1, ...v1]);
    await expect(receiveFirstMessage(first, envelope, remoteAddress)).resolves.toBe(true);
    await expect(readRoomMessageVersionFloor(storage, room, await remoteCommitment())).resolves.toBe(1);
    await first.close(false);

    const noFeatures = fakeTransport(false, 0, false, true);
    const restarted = new ModernConversation(storage, loader, noFeatures.transport);
    const restored = await restarted.connect(room, key(9), remoteAddress, await remoteCommitment());
    await restarted.verifyContact(true);
    await expect(readRoomMessageVersionFloor(storage, room, await remoteCommitment())).resolves.toBe(1);
    await restarted.sendWithReceipt('offline peer still gets V1');
    expect(noFeatures.sent).toHaveLength(1);
    expect(decodeRoomMessage(encryptedPlaintexts[0].slice(2), {
        roomId: room, senderIdentityReference: restored.ownFingerprint, recipientIdentityReference: await remoteCommitment(),
    }).version).toBe('room-message-v1');
    await restarted.close(false);
});

it('requires room-bound device control from the persisted message floor across reconnect without relay features', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const remoteIdentityReference = await remoteCommitment();
    const recordId = await roomMessageVersionFloorRecordId(room, remoteIdentityReference);
    await storage.write(ROOM_MESSAGE_VERSION_FLOOR_RECORD, recordId, new TextEncoder().encode(JSON.stringify({
        version: 1, roomId: room, remoteIdentityReference, minimumWrapperVersion: 1,
    })).buffer as ArrayBuffer);

    const firstTransport = fakeTransport(); // No room-message feature advertisement.
    const floorDispatch = jest.fn();
    Object.assign(firstTransport.transport.activeTransport()!, { setAuthenticatedMessageVersionFloor: floorDispatch });
    const first = new ModernConversation(storage, loader, firstTransport.transport);
    await first.connect(room, key(9), remoteAddress, remoteIdentityReference);
    await first.sendWithReceipt('restore room session without relay features');
    expect(floorDispatch).toHaveBeenCalledWith(1);
    expect(floorDispatch).toHaveBeenLastCalledWith(0);
    await first.requestTrustRefresh();
    const prefix = 'k3ncrypt-device-control-room-v2:';
    const firstControl = encryptedPlaintexts.map((value) => new TextDecoder().decode(value.slice(2))).find((value) => value.startsWith(prefix));
    expect(firstControl).toBeDefined();
    expect(JSON.parse(firstControl!.slice(prefix.length))).toMatchObject({ version: 2, conversationId: room,
        senderIdentityReference: expect.any(String), recipientIdentityReference: remoteIdentityReference,
        message: { type: 'trust-state-request' } });
    expect(await readRoomMessageVersionFloor(storage, room, remoteIdentityReference)).toBe(1);
    const channel = (first as unknown as { deviceControlChannel: { decode(value: ArrayBuffer): Promise<unknown> } }).deviceControlChannel;
    for (const type of ['enrollment-request', 'revocation', 'trust-state-request', 'trust-state-snapshot']) {
        const legacyControl = new TextEncoder().encode(`k3ncrypt-device-control-v1:${JSON.stringify({ type, payload: {} })}`).buffer as ArrayBuffer;
        await expect(channel.decode(legacyControl)).rejects.toThrow('Legacy device control');
    }
    await first.close(false);

    const noFeaturesAfterReconnect = fakeTransport();
    const reloaded = new ModernConversation(storage, loader, noFeaturesAfterReconnect.transport);
    await reloaded.connect(room, key(9), remoteAddress, remoteIdentityReference);
    await reloaded.sendWithReceipt('room session remains V1 after reconnect');
    await reloaded.requestTrustRefresh();
    const reloadedControl = encryptedPlaintexts.map((value) => new TextDecoder().decode(value.slice(2))).find((value) => value.startsWith(prefix));
    expect(reloadedControl).toBeDefined();
    expect(await readRoomMessageVersionFloor(storage, room, remoteIdentityReference)).toBe(1);

    await setContactChangeStatus(storage, remoteAddress, 'changed-pending-review');
    await expect(reloaded.requestTrustRefresh()).rejects.toThrow('identity requires review');
    const reloadedChannel = (reloaded as unknown as { deviceControlChannel: { decode(value: ArrayBuffer): Promise<unknown> } }).deviceControlChannel;
    const plaintext = new TextEncoder().encode(reloadedControl!).buffer as ArrayBuffer;
    await expect(reloadedChannel.decode(plaintext)).rejects.toThrow('identity requires review');
    await reloaded.close(false);
});

it('does not raise the message V1 floor when strict transport policy independently requires control v2', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const transport = fakeTransport(false, 0, true, true);
    const conversation = new ModernConversation(storage, loader, transport.transport);
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment());
    await seedVerifiedContact(storage, remoteAddress);
    await conversation.verifyContact(true);
    await conversation.sendWithReceipt('peer advertises message V1; do not infer from control V2');
    await expect(readRoomMessageVersionFloor(storage, room, await remoteCommitment())).resolves.toBe(0);
    await conversation.requestTrustRefresh();
    expect(encryptedPlaintexts.map((value) => new TextDecoder().decode(value.slice(2))).some((value) => value.startsWith('k3ncrypt-device-control-room-v2:'))).toBe(true);
    await expect(readRoomMessageVersionFloor(storage, room, await remoteCommitment())).resolves.toBe(0);
    await conversation.close(false);
});

it('atomically holds legacy outbox ciphertext on authenticated V1 transition and supports only a fresh V1 text retry', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const legacyTransport = fakeTransport(false, 0, false);
    const conversation = new ModernConversation(storage, loader, legacyTransport.transport);
    const heldUpdates: string[] = [];
    const deliveryStates: Array<{ id: string; state: string }> = [];
    conversation.onDeliveryUpdate((id, state) => { deliveryStates.push({ id, state }); if (state === 'held') heldUpdates.push(id); });
    const own = await conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), messageAcceptance(storage));
    const oldClientId = await conversation.sendWithReceipt('keep this user text for explicit retry');
    const before = JSON.parse(new TextDecoder().decode((await storage.read('modern-outbox', room))!)) as Array<Record<string, unknown>>;
    expect(before).toEqual([expect.objectContaining({ clientId: oldClientId })]);
    expect(before[0]).not.toHaveProperty('roomMessageVersion');

    const v1 = encodeRoomMessageV1({ roomId: room, senderIdentityReference: await remoteCommitment(),
        recipientIdentityReference: own.ownFingerprint, eventId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', kind: 'text',
        payload: new TextEncoder().encode('authenticated transition') });
    const inbound: EncryptedEnvelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: 1, ciphertext: 'opaque-latch-transition' }) } };
    decryptedBytes = new Uint8Array([1, 1, ...v1]);
    await expect(receiveFirstMessage(conversation, inbound, remoteAddress)).resolves.toBe(true);
    const held = JSON.parse(new TextDecoder().decode((await storage.read('modern-outbox', room))!)) as Array<Record<string, unknown>>;
    expect(held).toEqual([expect.objectContaining({ clientId: oldClientId, heldNotSentSecurely: true })]);
    expect(heldUpdates).toContain(oldClientId);
    await conversation.retryPending();
    expect(legacyTransport.sent).toHaveLength(1); // The legacy event was relayed before the floor transition.
    await conversation.acceptDelivery('relay-1');
    expect(deliveryStates).not.toContainEqual({ id: oldClientId, state: 'accepted' });
    expect(await conversation.isHeldNotSentSecurely(oldClientId)).toBe(true);
    await conversation.rejectDelivery('relay-1');
    expect(deliveryStates.at(-1)).toEqual({ id: oldClientId, state: 'held' });

    const newClientId = await conversation.sendWithReceipt('keep this user text for explicit retry', undefined, oldClientId);
    expect(newClientId).not.toBe(oldClientId);
    expect(legacyTransport.sent).toHaveLength(2);
    const next = JSON.parse(new TextDecoder().decode((await storage.read('modern-outbox', room))!)) as Array<Record<string, unknown>>;
    expect(next).toEqual([expect.objectContaining({ clientId: newClientId, roomMessageVersion: 1 })]);
    await conversation.close(false);
});

it('terminally rejects legacy after the floor is latched and accepts the next valid V1 message', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const storage = new Storage();
    const conversation = new ModernConversation(storage, loader, fakeTransport().transport);
    const own = await conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), messageAcceptance(storage));
    const makeEnvelope = (tag: string, messageType = 1): EncryptedEnvelope => ({ version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: messageType, ciphertext: tag }) } });
    const establish = encodeRoomMessageV1({ roomId: room, senderIdentityReference: await remoteCommitment(),
        recipientIdentityReference: own.ownFingerprint, eventId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'text',
        payload: new TextEncoder().encode('establish floor') });
    decryptedBytes = new Uint8Array([1, 1, ...establish]);
    await expect(receiveFirstMessage(conversation, makeEnvelope('opaque-latch-establish', 0), remoteAddress)).resolves.toBe(true);
    const legacy = new TextEncoder().encode('late legacy from prior mailbox');
    decryptedBytes = new Uint8Array([1, 1, ...legacy]);
    await expect(receiveDecision(conversation, makeEnvelope('opaque-late-legacy'), remoteAddress)).resolves.toEqual({
        outcome: 'permanent-rejection', reasonClass: 'unsupported-message',
    });
    const nextV1 = encodeRoomMessageV1({ roomId: room, senderIdentityReference: await remoteCommitment(),
        recipientIdentityReference: own.ownFingerprint, eventId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', kind: 'text',
        payload: new TextEncoder().encode('valid after poison') });
    decryptedBytes = new Uint8Array([1, 1, ...nextV1]);
    await expect(receiveFirstMessage(conversation, makeEnvelope('opaque-next-v1'), remoteAddress)).resolves.toBe(true);
    const history = JSON.parse(new TextDecoder().decode((await storage.read('product-messages', room))!)) as Array<{ text: string }>;
    expect(history.map((item) => item.text)).toEqual(['establish floor', 'valid after poison']);
    await conversation.close(false);
});

it('K3-308 N (ADR 0010 A2): accepts a kind 4 session-start invisibly, commits the session and delivers the next message', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const storage = new Storage();
    const received: string[] = [];
    const conversation = new ModernConversation(storage, loader, fakeTransport().transport);
    const own = await conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), messageAcceptance(storage, received));
    const makeEnvelope = (tag: string, messageType = 1): EncryptedEnvelope => ({ version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: messageType, ciphertext: tag }) } });
    const sessionStart = encodeRoomMessageV1({ roomId: room, senderIdentityReference: await remoteCommitment(),
        recipientIdentityReference: own.ownFingerprint, eventId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4', kind: 'text', payload: new Uint8Array() });
    sessionStart[new TextEncoder().encode('K3NCRYPT/ROOM-MESSAGE\0').byteLength + 1] = 4;
    decryptedBytes = new Uint8Array([1, 1, ...sessionStart]);

    await expect(receiveDecision(conversation, makeEnvelope('opaque-session-start', 0), remoteAddress)).resolves.toEqual({ outcome: 'accepted' });
    expect(await storage.read('vodozemac-session', room)).toBeDefined();
    expect(await storage.read('product-messages', room)).toBeUndefined();
    expect(received).toEqual([]);
    // The same frame again is a duplicate, never a visible message.
    await expect(receiveDecision(conversation, makeEnvelope('opaque-session-start-copy'), remoteAddress)).resolves.toEqual({ outcome: 'accepted' });
    expect(received).toEqual([]);

    const next = encodeRoomMessageV1({ roomId: room, senderIdentityReference: await remoteCommitment(),
        recipientIdentityReference: own.ownFingerprint, eventId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb4', kind: 'text',
        payload: new TextEncoder().encode('after the session start') });
    decryptedBytes = new Uint8Array([1, 1, ...next]);
    await expect(receiveDecision(conversation, makeEnvelope('opaque-after-start'), remoteAddress)).resolves.toEqual({ outcome: 'accepted' });
    expect(received).toEqual(['after the session start']);
    await conversation.close(false);
});

it('K3-308 N: drops an authenticated kind 4 frame with a body, or an unknown kind, and delivers the next message', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const storage = new Storage();
    const received: string[] = [];
    const conversation = new ModernConversation(storage, loader, fakeTransport().transport);
    const own = await conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), messageAcceptance(storage, received));
    const makeEnvelope = (tag: string, messageType = 1): EncryptedEnvelope => ({ version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: messageType, ciphertext: tag }) } });
    const frame = async (kindByte: number) => {
        const bytes = encodeRoomMessageV1({ roomId: room, senderIdentityReference: await remoteCommitment(),
            recipientIdentityReference: own.ownFingerprint, eventId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc4', kind: 'text',
            payload: new TextEncoder().encode('hidden body') });
        bytes[new TextEncoder().encode('K3NCRYPT/ROOM-MESSAGE\0').byteLength + 1] = kindByte;
        return new Uint8Array([1, 1, ...bytes]);
    };
    decryptedBytes = await frame(4);
    await expect(receiveDecision(conversation, makeEnvelope('opaque-start-with-body', 0), remoteAddress))
        .resolves.toEqual({ outcome: 'permanent-rejection', reasonClass: 'authenticated-invalid' });
    // Owner 2026-12-07 (forward compatibility): an unknown kind is dropped with a terminal answer, never held as
    // retryable, because a held delivery blocks every later message in the chat (relay replay stops at it).
    decryptedBytes = await frame(5);
    await expect(receiveDecision(conversation, makeEnvelope('opaque-future-kind', 0), remoteAddress))
        .resolves.toEqual({ outcome: 'permanent-rejection', reasonClass: 'unsupported-message' });
    expect(received).toEqual([]);
    expect(await storage.read('product-messages', room)).toBeUndefined();
    const next = encodeRoomMessageV1({ roomId: room, senderIdentityReference: await remoteCommitment(),
        recipientIdentityReference: own.ownFingerprint, eventId: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd5', kind: 'text',
        payload: new TextEncoder().encode('after the unknown kind') });
    decryptedBytes = new Uint8Array([1, 1, ...next]);
    await expect(receiveDecision(conversation, makeEnvelope('opaque-after-unknown', 0), remoteAddress)).resolves.toEqual({ outcome: 'accepted' });
    expect(received).toEqual(['after the unknown kind']);
    await conversation.close(false);
});

it('fails closed on corrupted floor state without encrypting or submitting a legacy message', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const storage = new Storage();
    const transport = fakeTransport(false, 0, false);
    const conversation = new ModernConversation(storage, loader, transport.transport);
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment());
    const recordId = await roomMessageVersionFloorRecordId(room, await remoteCommitment());
    await storage.write(ROOM_MESSAGE_VERSION_FLOOR_RECORD, recordId, new TextEncoder().encode('{broken').buffer as ArrayBuffer);
    await expect(conversation.sendWithReceipt('must not become legacy')).rejects.toThrow('corrupted');
    expect(encryptions).toBe(0);
    expect(transport.sent).toHaveLength(0);
    expect(await storage.read('modern-outbox', room)).toBeUndefined();
    await conversation.close(false);
});

it('rejects reserved protocol-looking text and oversize UTF-8 before writing an outbox item', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const transport = fakeTransport();
    const conversation = new ModernConversation(storage, loader, transport.transport);
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment());
    await seedVerifiedContact(storage, remoteAddress);
    await conversation.verifyContact(true);
    await expect(conversation.sendWithReceipt('K3NCRYPT/ROOM-MESSAGE\0ordinary text')).rejects.toThrow('reserved protocol marker');
    await expect(conversation.sendWithReceipt('\0K3NCI\x01ordinary text')).rejects.toThrow('reserved protocol marker');
    await expect(conversation.sendWithReceipt('k3ncrypt-file-not-a-reference')).rejects.toThrow('reserved protected-file marker');
    await expect(conversation.sendWithReceipt('😀'.repeat(5_000))).rejects.toThrow('UTF-8 bytes');
    expect(await storage.read('modern-outbox', room)).toBeUndefined();
    expect(transport.sent).toHaveLength(0);
    await conversation.close();
});

it('rejects a wrong-room first-prekey wrapper before durable account, session, message, or ACK acceptance', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const storage = new Storage();
    const delivered = jest.fn(messageAcceptance(storage));
    const conversation = new ModernConversation(storage, loader, fakeTransport().transport);
    const own = await conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), delivered);
    const accountBefore = await storage.read('vodozemac-account', 'local');
    expect(accountBefore).toBeDefined();
    const wrongRoom = encodeRoomMessageV1({ roomId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        senderIdentityReference: await remoteCommitment(), recipientIdentityReference: own.ownFingerprint,
        eventId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', kind: 'text', payload: new TextEncoder().encode('must reject') });
    decryptedBytes = new Uint8Array([1, 1, ...wrongRoom]);
    const envelope: EncryptedEnvelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: 0, ciphertext: 'opaque-wrong-room' }) } };
    await expect(receiveDecision(conversation, envelope, remoteAddress)).resolves.toEqual({ outcome: 'permanent-rejection', reasonClass: 'authenticated-invalid' });
    expect(await storage.read('vodozemac-account', 'local')).toEqual(accountBefore);
    expect(await storage.read('vodozemac-session', room)).toBeUndefined();
    expect(await storage.read('product-messages', room)).toBeUndefined();
    expect(await storage.read('modern-seen-m1-v1', room)).toBeUndefined();
    expect(delivered).not.toHaveBeenCalled();
    await conversation.close();
});

it('rolls back every first-prekey acceptance record on transaction abort and accepts the identical retry after recovery', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const storage = new Storage();
    const received: string[] = [];
    const conversation = new ModernConversation(storage, loader, fakeTransport().transport);
    const own = await conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), messageAcceptance(storage, received));
    const accountBefore = await storage.read('vodozemac-account', 'local');
    const compareAndSwap = jest.spyOn(storage, 'compareAndSwapRecords');
    const contactBefore = await storage.read('contact-identity', remoteAddress);
    const wrapper = encodeRoomMessageV1({ roomId: room, senderIdentityReference: await remoteCommitment(),
        recipientIdentityReference: own.ownFingerprint, eventId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', kind: 'text',
        payload: new TextEncoder().encode('retry after atomic abort') });
    decryptedBytes = new Uint8Array([1, 1, ...wrapper]);
    const envelope: EncryptedEnvelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: 0, ciphertext: 'opaque-transaction-retry' }) } };
    storage.failNextCas = 'before';
    await expect(receiveFirstMessage(conversation, envelope, remoteAddress)).rejects.toThrow();
    expect(await storage.read('vodozemac-account', 'local')).toEqual(accountBefore);
    expect(await storage.read('vodozemac-session', room)).toBeUndefined();
    expect(await storage.read('contact-identity', remoteAddress)).toEqual(contactBefore);
    expect(await storage.read('product-messages', room)).toBeUndefined();
    expect(await storage.read('modern-seen', room)).toBeUndefined();
    expect(await storage.read('modern-seen-m1-v1', room)).toBeUndefined();
    expect(await storage.read('modern-seen-room-message-v1', room)).toBeUndefined();
    expect(received).toEqual([]);

    decryptedBytes = new Uint8Array([1, 1, ...wrapper]);
    await expect(receiveFirstMessage(conversation, envelope, remoteAddress)).resolves.toBe(true);
    expect(received).toEqual(['retry after atomic abort']);
    expect(await storage.read('vodozemac-account', 'local')).toBeDefined();
    expect(compareAndSwap.mock.calls.some(([updates]) =>
        ['vodozemac-account', 'vodozemac-session', 'product-messages', 'modern-seen', 'modern-seen-m1-v1', 'modern-seen-room-message-v1']
            .every((type) => updates.some((item) => item.recordType === type)))).toBe(true);
    expect(await storage.read('vodozemac-session', room)).toBeDefined();
    expect(JSON.parse(new TextDecoder().decode((await storage.read('product-messages', room))!))).toHaveLength(1);
    expect(await readReplayEntries(storage, 'modern-seen-m1-v1', room)).toHaveLength(1);
    expect(await readReplayEntries(storage, 'modern-seen-room-message-v1', room)).toHaveLength(1);
    await expect(receiveFirstMessage(conversation, envelope, remoteAddress)).resolves.toBe(true);
    expect(received).toEqual(['retry after atomic abort']);
    await conversation.close();
});

it('resolves uncertain first-prekey transaction completion only after all durable acceptance records are present', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const storage = new Storage();
    const received: string[] = [];
    const conversation = new ModernConversation(storage, loader, fakeTransport().transport);
    const own = await conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), messageAcceptance(storage, received));
    const wrapper = encodeRoomMessageV1({ roomId: room, senderIdentityReference: await remoteCommitment(),
        recipientIdentityReference: own.ownFingerprint, eventId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', kind: 'text',
        payload: new TextEncoder().encode('durably committed once') });
    decryptedBytes = new Uint8Array([1, 1, ...wrapper]);
    const envelope: EncryptedEnvelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: 0, ciphertext: 'opaque-uncertain-first-prekey' }) } };
    storage.failNextCas = 'after';
    await expect(receiveFirstMessage(conversation, envelope, remoteAddress)).resolves.toBe(true);
    expect(received).toEqual(['durably committed once']);
    expect(await storage.read('vodozemac-account', 'local')).toBeDefined();
    expect(await storage.read('vodozemac-session', room)).toBeDefined();
    expect(await storage.read('product-messages', room)).toBeDefined();
    expect(await storage.read('modern-seen', room)).toBeDefined();
    expect(await storage.read('modern-seen-m1-v1', room)).toBeDefined();
    expect(await storage.read('modern-seen-room-message-v1', room)).toBeDefined();
    await expect(receiveFirstMessage(conversation, envelope, remoteAddress)).resolves.toBe(true);
    expect(received).toEqual(['durably committed once']);
    await conversation.close();
});

it('rejects an established-session cross-room file reference before the application consumer runs', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const delivered = jest.fn(messageAcceptance(storage));
    const conversation = new ModernConversation(storage, loader, fakeTransport().transport);
    const own = await conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), delivered);
    await seedVerifiedContact(storage, remoteAddress);
    const good = encodeRoomMessageV1({ roomId: room, senderIdentityReference: await remoteCommitment(),
        recipientIdentityReference: own.ownFingerprint, eventId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', kind: 'text',
        payload: new TextEncoder().encode('establish') });
    decryptedBytes = new Uint8Array([1, 1, ...good]);
    const first: EncryptedEnvelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: 0, ciphertext: 'opaque-first' }) } };
    await expect(receiveFirstMessage(conversation, first, remoteAddress)).resolves.toBe(true);
    const messagesBefore = await storage.read('product-messages', room);
    const sessionBefore = await storage.read('vodozemac-session', room);
    const moved = encodeRoomMessageV1({ roomId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        senderIdentityReference: await remoteCommitment(), recipientIdentityReference: own.ownFingerprint,
        eventId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', kind: 'attachment-reference',
        payload: new TextEncoder().encode('k3ncrypt-file-cross-room') });
    decryptedBytes = new Uint8Array([1, 1, ...moved]);
    const second: EncryptedEnvelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: 1, ciphertext: 'opaque-second' }) } };
    await expect(receiveDecision(conversation, second, remoteAddress)).resolves.toEqual({ outcome: 'permanent-rejection', reasonClass: 'authenticated-invalid' });
    expect(await storage.read('product-messages', room)).toEqual(messagesBefore);
    expect(await storage.read('vodozemac-session', room)).toEqual(sessionBefore);
    expect(delivered).toHaveBeenCalledTimes(1);
    await conversation.close();
});

it('rejects a valid-room first-prekey wrapper whose claimed sender identity is not the identity in the fetched Olm bundle', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const storage = new Storage();
    const delivered = jest.fn(messageAcceptance(storage));
    const conversation = new ModernConversation(storage, loader, fakeTransport().transport);
    const own = await conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), delivered);
    const accountBefore = await storage.read('vodozemac-account', 'local');
    const contactBefore = await storage.read('contact-identity', remoteAddress);
    const forgedIdentity = await fingerprintVodozemacIdentity({ curve25519: key(8), ed25519: key(9) });
    const forged = encodeRoomMessageV1({ roomId: room, senderIdentityReference: forgedIdentity,
        recipientIdentityReference: own.ownFingerprint, eventId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', kind: 'text',
        payload: new TextEncoder().encode('forged identity') });
    decryptedBytes = new Uint8Array([1, 1, ...forged]);
    const envelope: EncryptedEnvelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: 0, ciphertext: 'opaque-forged-first' }) } };
    await expect(receiveDecision(conversation, envelope, remoteAddress)).resolves.toEqual({ outcome: 'permanent-rejection', reasonClass: 'authenticated-invalid' });
    expect(await storage.read('vodozemac-account', 'local')).toEqual(accountBefore);
    expect(await storage.read('vodozemac-session', room)).toBeUndefined();
    expect(await storage.read('contact-identity', remoteAddress)).toEqual(contactBefore);
    expect(await storage.read('product-messages', room)).toBeUndefined();
    expect(await storage.read('modern-seen-m1-v1', room)).toBeUndefined();
    expect(await storage.read('modern-seen-room-message-v1', room)).toBeUndefined();
    expect(delivered).not.toHaveBeenCalled();
    await conversation.close();
});

it('rejects an established-session wrapper claiming another K3 identity before acceptance', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const storage = new Storage();
    const delivered = jest.fn(messageAcceptance(storage));
    const conversation = new ModernConversation(storage, loader, fakeTransport().transport);
    const own = await conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), delivered);
    await seedVerifiedContact(storage, remoteAddress);
    const establish = encodeRoomMessageV1({ roomId: room, senderIdentityReference: await remoteCommitment(),
        recipientIdentityReference: own.ownFingerprint, eventId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', kind: 'text',
        payload: new TextEncoder().encode('establish') });
    decryptedBytes = new Uint8Array([1, 1, ...establish]);
    const first: EncryptedEnvelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: 0, ciphertext: 'opaque-establish' }) } };
    await expect(receiveFirstMessage(conversation, first, remoteAddress)).resolves.toBe(true);
    const messagesBefore = await storage.read('product-messages', room);
    const sessionBefore = await storage.read('vodozemac-session', room);
    const replayBefore = await storage.read('modern-seen-room-message-v1', room);
    const decryptionsBefore = sessionDecryptions;
    const forgedIdentity = await fingerprintVodozemacIdentity({ curve25519: key(8), ed25519: key(9) });
    const forged = encodeRoomMessageV1({ roomId: room, senderIdentityReference: forgedIdentity,
        recipientIdentityReference: own.ownFingerprint, eventId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', kind: 'text',
        payload: new TextEncoder().encode('forged established identity') });
    decryptedBytes = new Uint8Array([1, 1, ...forged]);
    const next: EncryptedEnvelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: 1, ciphertext: 'opaque-forged-established' }) } };
    await expect(receiveDecision(conversation, next, remoteAddress)).resolves.toEqual({ outcome: 'permanent-rejection', reasonClass: 'authenticated-invalid' });
    expect(sessionDecryptions).toBe(decryptionsBefore + 1);
    expect(await storage.read('product-messages', room)).toEqual(messagesBefore);
    expect(await storage.read('vodozemac-session', room)).toEqual(sessionBefore);
    expect(await storage.read('modern-seen-room-message-v1', room)).toEqual(replayBefore);
    expect(delivered).toHaveBeenCalledTimes(1);
    await conversation.close();
});

// M1c review mode. Invariant: an identity change invalidates verification and pauses
// content, but the person must still be able to open the chat to check the new number.
it('opens a conversation in review mode when a number change is pending; content stays blocked until an explicit check', async () => {
    const pair = await verifiedPeerPair();
    try {
        const pinned = JSON.parse(new TextDecoder().decode((await pair.aliceStorage.read('contact-identity', remoteAddress))!)) as Record<string, unknown>;
        const changed = { ...pinned, verification: 'unverified', changeStatus: 'changed-pending-review', identityChangedAt: Date.now(),
            pendingIdentity: { identityId: pinned.identityId, algorithm: pinned.algorithm, publicKey: pinned.publicKey } };
        delete (changed as Record<string, unknown>).verifiedAt;
        await pair.aliceStorage.write('contact-identity', remoteAddress, new TextEncoder().encode(JSON.stringify(changed)).buffer as ArrayBuffer);
        await pair.alice.close(false);
        const reopened = new ModernConversation(pair.aliceStorage, loader, fakeTransport().transport);
        try {
            await expect(reopened.connect(room, key(9), remoteAddress, await remoteCommitment())).resolves.toEqual(expect.objectContaining({ ownFingerprint: expect.any(String) }));
            expect((await reopened.getContact())?.changeStatus).toBe('changed-pending-review');
            await expect(reopened.sendWithReceipt('must not send')).rejects.toThrow();
            await expect(reopened.fileTransferBinding(true)).rejects.toThrow();
            await expect(reopened.fileTransferBinding(false)).rejects.toThrow();
            await expect(reopened.createAuthenticatedCallComposition()).rejects.toThrow();
            await expect(reopened.verifyContact(true)).rejects.toThrow();
            await reopened.acceptChangedIdentity();
            const accepted = await reopened.getContact();
            expect(accepted).toEqual(expect.objectContaining({ changeStatus: 'unchanged', verification: 'unverified' }));
            await reopened.verifyContact(true);
            expect((await reopened.getContact())?.verification).toBe('verified');
        } finally { await reopened.close(false); }
    } finally { await pair.bob.close(); }
});

it('rejects first-session and established-session delivery while contact identity review is pending', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const firstStorage = new Storage();
    const firstDelivered = jest.fn(messageAcceptance(firstStorage));
    const first = new ModernConversation(firstStorage, loader, fakeTransport().transport);
    await first.connect(room, key(9), remoteAddress, await remoteCommitment(), firstDelivered);
    await setContactChangeStatus(firstStorage, remoteAddress, 'changed-pending-review');
    const pinnedBefore = await firstStorage.read('contact-identity', remoteAddress);
    const firstEnvelope: EncryptedEnvelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: 0, ciphertext: 'opaque-changed-first' }) } };
    await expect(receiveDecision(first, firstEnvelope, remoteAddress)).resolves.toEqual({ outcome: 'permanent-rejection', reasonClass: 'identity-changed' });
    expect(await firstStorage.read('contact-identity', remoteAddress)).toEqual(pinnedBefore);
    expect(await firstStorage.read('vodozemac-session', room)).toBeUndefined();
    expect(firstDelivered).not.toHaveBeenCalled();
    await first.close();

    const establishedStorage = new Storage();
    const establishedDelivered = jest.fn(messageAcceptance(establishedStorage));
    const established = new ModernConversation(establishedStorage, loader, fakeTransport().transport);
    const own = await established.connect(room, key(9), remoteAddress, await remoteCommitment(), establishedDelivered);
    await seedVerifiedContact(establishedStorage, remoteAddress);
    const initial = encodeRoomMessageV1({ roomId: room, senderIdentityReference: await remoteCommitment(),
        recipientIdentityReference: own.ownFingerprint, eventId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', kind: 'text', payload: new TextEncoder().encode('initial') });
    decryptedBytes = new Uint8Array([1, 1, ...initial]);
    await expect(receiveFirstMessage(established, firstEnvelope, remoteAddress)).resolves.toBe(true);
    await setContactChangeStatus(establishedStorage, remoteAddress, 'changed-pending-review');
    const beforeCount = sessionDecryptions;
    const staleEnvelope: EncryptedEnvelope = { ...firstEnvelope, data: { version: 1, olmMessage: JSON.stringify({ version: 1, message_type: 1, ciphertext: 'opaque-changed-established' }) } };
    await expect(receiveDecision(established, staleEnvelope, remoteAddress)).resolves.toEqual({ outcome: 'permanent-rejection', reasonClass: 'identity-changed' });
    expect(sessionDecryptions).toBe(beforeCount);
    expect(establishedDelivered).toHaveBeenCalledTimes(1);
    await established.close();
});

it('keeps queued outbound ciphertext blocked after identity change and resumes only for the same current identity', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const relay = fakeTransport(false, 1);
    const conversation = new ModernConversation(storage, loader, relay.transport);
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment());
    await seedVerifiedContact(storage, remoteAddress);
    const clientId = await conversation.sendWithReceipt('queued before identity change');
    expect(relay.sent).toHaveLength(0);
    const before = JSON.parse(new TextDecoder().decode((await storage.read('modern-outbox', room))!)) as Array<Record<string, unknown>>;
    expect(before).toHaveLength(1);
    expect(before[0].recipientIdentityReference).toBe(await remoteCommitment());
    await setContactChangeStatus(storage, remoteAddress, 'changed-pending-review');
    await conversation.retryPending();
    expect(relay.sent).toHaveLength(0);
    expect(JSON.parse(new TextDecoder().decode((await storage.read('modern-outbox', room))!))).toHaveLength(1);
    await setContactChangeStatus(storage, remoteAddress, 'unchanged');
    await conversation.retryPending();
    expect(relay.sent).toHaveLength(1);
    expect(relay.sent[0]).toEqual(before[0].envelope);
    expect(JSON.parse(new TextDecoder().decode((await storage.read('modern-outbox', room))!))[0].clientId).toBe(clientId);
    await conversation.close();
});

it('accepts a changed identity only through review, keeps old queued ciphertext blocked, and sends future V1 traffic to the new pin', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const oldTransport = fakeTransport(false, 1, true);
    const oldConversation = new ModernConversation(storage, loader, oldTransport.transport);
    await oldConversation.connect(room, key(9), remoteAddress, await remoteCommitment());
    await seedVerifiedContact(storage, remoteAddress);
    await oldConversation.sendWithReceipt('old recipient ciphertext');
    const oldPending = JSON.parse(new TextDecoder().decode((await storage.read('modern-outbox', room))!)) as Array<Record<string, unknown>>;
    expect(oldPending).toHaveLength(1);

    const newIdentity = { curve25519: key(8), ed25519: key(9) };
    const newFingerprint = await fingerprintVodozemacIdentity(newIdentity);
    await new ContactIdentityRegistry(storage).observe(remoteAddress, {
        identityId: newFingerprint, publicKey: new TextEncoder().encode(JSON.stringify(newIdentity)), algorithm: 'Olm-Curve25519+Ed25519', verification: 'unverified',
    });
    await oldConversation.acceptChangedIdentity();
    expect(await oldConversation.getContact()).toMatchObject({ identityId: newFingerprint, changeStatus: 'unchanged', verification: 'unverified' });
    await oldConversation.close(false);

    const newBundle = { ...bundle, identity: newIdentity, oneTimeKeys: [{ id: 'otk-remote-new', key: key(10) }] };
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(newBundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(newBundle.oneTimeKeys[0]);
    const newTransport = fakeTransport(false, 0, true);
    const newConversation = new ModernConversation(storage, loader, newTransport.transport);
    const own = await newConversation.connect(room, key(9), remoteAddress, newFingerprint);
    await newConversation.verifyContact(true, newFingerprint);
    await newConversation.retryPending();
    expect(newTransport.sent).toHaveLength(0);
    await newConversation.sendWithReceipt('new identity session');
    expect(newTransport.sent).toHaveLength(1);
    const outbox = JSON.parse(new TextDecoder().decode((await storage.read('modern-outbox', room))!)) as Array<Record<string, unknown>>;
    expect(outbox).toHaveLength(2);
    expect(outbox[0]).toEqual(oldPending[0]);
    const encoded = encryptedPlaintexts.at(-1)!;
    expect(decodeRoomMessage(encoded.slice(2), { roomId: room, senderIdentityReference: own.ownFingerprint,
        recipientIdentityReference: newFingerprint })).toMatchObject({ version: 'room-message-v1' });
    await newConversation.close();
});

it('deduplicates authenticated event identity within its room and rejects conflicting event-ID reuse', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const storage = new Storage();
    const consumer = jest.fn(messageAcceptance(storage));
    const conversation = new ModernConversation(storage, loader, fakeTransport().transport);
    const own = await conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), consumer);
    const eventId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const wrapper = encodeRoomMessageV1({ roomId: room, senderIdentityReference: await remoteCommitment(),
        recipientIdentityReference: own.ownFingerprint, eventId, kind: 'text', payload: new TextEncoder().encode('once') });
    decryptedBytes = new Uint8Array([1, 1, ...wrapper]);
    const first: EncryptedEnvelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: 0, ciphertext: 'opaque-event-first' }) } };
    await expect(receiveFirstMessage(conversation, first, remoteAddress)).resolves.toBe(true);
    expect(consumer).toHaveBeenCalledTimes(1);

    decryptedBytes = new Uint8Array([1, 1, ...wrapper]);
    const duplicate: EncryptedEnvelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: 0, ciphertext: 'opaque-event-replay' }) } };
    await expect(receiveFirstMessage(conversation, duplicate, remoteAddress)).resolves.toBe(true);
    expect(consumer).toHaveBeenCalledTimes(1);

    const conflicting = encodeRoomMessageV1({ roomId: room, senderIdentityReference: await remoteCommitment(),
        recipientIdentityReference: own.ownFingerprint, eventId, kind: 'text', payload: new TextEncoder().encode('changed') });
    decryptedBytes = new Uint8Array([1, 1, ...conflicting]);
    const conflictEnvelope: EncryptedEnvelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: 0, ciphertext: 'opaque-event-conflict' }) } };
    await expect(receiveDecision(conversation, conflictEnvelope, remoteAddress)).resolves.toEqual({ outcome: 'permanent-rejection', reasonClass: 'authenticated-invalid' });
    expect(consumer).toHaveBeenCalledTimes(1);
    await conversation.close();
});

it('K3-308: a re-sent copy (same frame id, new ciphertext) is shown once, even after 60 newer messages', async () => {
    // ADR 0010 re-send window: newest 50, at most 7 days. The seen record keeps every event id (no eviction), so a
    // re-sent copy inside that window is always recognised.
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const storage = new Storage();
    const consumer = jest.fn(messageAcceptance(storage));
    const conversation = new ModernConversation(storage, loader, fakeTransport().transport);
    const own = await conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), consumer);
    const frame = async (n: number, text: string) => encodeRoomMessageV1({ roomId: room, senderIdentityReference: await remoteCommitment(),
        recipientIdentityReference: own.ownFingerprint, eventId: `eeeeeeee-eeee-4eee-8eee-${n.toString(16).padStart(12, '0')}`, kind: 'text',
        payload: new TextEncoder().encode(text) });
    const envelope = (ciphertext: string, type = 1): EncryptedEnvelope => ({ version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: type, ciphertext }) } });
    const original = await frame(0, 'sent before the repair');
    decryptedBytes = new Uint8Array([1, 1, ...original]);
    await expect(receiveFirstMessage(conversation, envelope('opaque-original', 0), remoteAddress)).resolves.toBe(true);
    for (let n = 1; n <= 60; n++) {
        decryptedBytes = new Uint8Array([1, 1, ...await frame(n, `newer ${n}`)]);
        await expect(receiveDecision(conversation, envelope(`opaque-newer-${n}`), remoteAddress)).resolves.toEqual({ outcome: 'accepted' });
    }
    expect(consumer).toHaveBeenCalledTimes(61);
    decryptedBytes = new Uint8Array([1, 1, ...original]);
    await expect(receiveDecision(conversation, envelope('opaque-re-sent-on-the-fresh-session'), remoteAddress)).resolves.toEqual({ outcome: 'accepted' });
    expect(consumer).toHaveBeenCalledTimes(61);
    decryptedBytes = undefined;
    await conversation.close();
});

it('migrates a 20000-marker vault without eviction and durably accepts new messages across restart', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const storage = new Storage();
    const consumer = jest.fn(messageAcceptance(storage));
    const conversation = new ModernConversation(storage, loader, fakeTransport().transport);
    const own = await conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), consumer);
    const wrapper = encodeRoomMessageV1({ roomId: room, senderIdentityReference: await remoteCommitment(),
        recipientIdentityReference: own.ownFingerprint, eventId: '12121212-1212-4212-8212-121212121212', kind: 'text',
        payload: new TextEncoder().encode('cap evidence message') });
    const acceptedEnvelope: EncryptedEnvelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: 0, ciphertext: 'opaque-replay-cap-accepted' }) } };
    decryptedBytes = new Uint8Array([1, 1, ...wrapper]);
    await expect(receiveFirstMessage(conversation, acceptedEnvelope, remoteAddress)).resolves.toBe(true);
    const acceptedM1 = await envelopeIdForEnvelope(room, acceptedEnvelope);
    await conversation.close();

    const markers = Array.from({ length: 19_999 }, (_, index) => `v1:${(index + 1).toString(16).padStart(64, '0')}`);
    markers.push(acceptedM1);
    await storage.write('modern-seen-m1-v1', room, new TextEncoder().encode(JSON.stringify({ version: 1, ids: markers })).buffer as ArrayBuffer);
    // Legacy V1 acceptance wrote a ciphertext id and authenticated event id per
    // message. Model 10,000 V1 messages reaching the old 20,000-marker cliff.
    const events = Array.from({ length: 10_000 }, (_, index) => ({ id: markers[index * 2], commitment: `v1:${'a'.repeat(64)}` }));
    await storage.write('modern-seen-room-message-v1', room, new TextEncoder().encode(JSON.stringify({ version: 1, events })).buffer as ArrayBuffer);
    // Replace the just-created v2 fixture with the legacy single-record form.
    await storage.delete('modern-seen-m1-v1', `${room}:replay:0`);
    await storage.delete('modern-seen-room-message-v1', `${room}:replay:0`);

    const restarted = new ModernConversation(storage, loader, fakeTransport().transport);
    await restarted.connect(room, key(9), remoteAddress, await remoteCommitment(), consumer);
    const decryptionsBeforeReplay = sessionDecryptions;
    await expect(receiveDecision(restarted, acceptedEnvelope, remoteAddress)).resolves.toEqual({ outcome: 'accepted' });
    expect(sessionDecryptions).toBe(decryptionsBeforeReplay);
    expect(consumer).toHaveBeenCalledTimes(1);

    const unknownAtCap: EncryptedEnvelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: 0, ciphertext: 'opaque-replay-cap-new' }) } };
    const freshWrapper = encodeRoomMessageV1({ roomId: room, senderIdentityReference: await remoteCommitment(),
        recipientIdentityReference: own.ownFingerprint, eventId: '34343434-3434-4434-8434-343434343434', kind: 'text',
        payload: new TextEncoder().encode('after replay cap') });
    decryptedBytes = new Uint8Array([1, 1, ...freshWrapper]);
    storage.failNextCas = 'before';
    await expect(receiveDecision(restarted, unknownAtCap, remoteAddress)).resolves.toEqual({ outcome: 'retryable' });
    expect(consumer).toHaveBeenCalledTimes(2);
    const rootAfterAbort = JSON.parse(new TextDecoder().decode((await storage.read('modern-seen-m1-v1', room))!));
    expect(rootAfterAbort.version).toBe(1);
    expect(await storage.read('modern-seen-m1-v1', `${room}:replay:0`)).toBeUndefined();
    await restarted.close();

    const afterAbortedMigrationRestart = new ModernConversation(storage, loader, fakeTransport().transport);
    await afterAbortedMigrationRestart.connect(room, key(9), remoteAddress, await remoteCommitment(), consumer);
    decryptedBytes = new Uint8Array([1, 1, ...freshWrapper]);
    const migrationStartedAt = Date.now();
    await expect(receiveDecision(afterAbortedMigrationRestart, unknownAtCap, remoteAddress)).resolves.toEqual({ outcome: 'accepted' });
    expect(Date.now() - migrationStartedAt).toBeLessThan(10_000);
    expect(consumer).toHaveBeenCalledTimes(3);
    expect(JSON.parse(new TextDecoder().decode((await storage.read('product-messages', room))!))).toHaveLength(2);
    expect(await readReplayEntries(storage, 'modern-seen-m1-v1', room)).toHaveLength(20_001);
    expect(await readReplayEntries(storage, 'modern-seen-room-message-v1', room)).toHaveLength(10_001);
    const segmentedBytes = async (recordType: string): Promise<number> => {
        const rootBytes = (await storage.read(recordType, room))!;
        const root = JSON.parse(new TextDecoder().decode(rootBytes)) as { segmentCount: number; entryCount: number; version: number };
        expect(root.version).toBe(2);
        const pages = await Promise.all(Array.from({ length: root.segmentCount }, (_, index) => storage.read(recordType, `${room}:replay:${index}`)));
        const decodedPages = pages.map((page) => JSON.parse(new TextDecoder().decode(page!)) as { entries: unknown[] });
        expect(decodedPages.every((page) => page.entries.length <= 256)).toBe(true);
        expect(decodedPages.reduce((sum, page) => sum + page.entries.length, 0)).toBe(root.entryCount);
        return rootBytes.byteLength + pages.reduce((sum, page) => sum + (page?.byteLength ?? 0), 0);
    };
    expect(await segmentedBytes('modern-seen-m1-v1') + await segmentedBytes('modern-seen-room-message-v1')).toBeLessThan(4 * 1024 * 1024);
    const decryptionsAfterAcceptance = sessionDecryptions;
    await expect(receiveDecision(afterAbortedMigrationRestart, unknownAtCap, remoteAddress)).resolves.toEqual({ outcome: 'accepted' });
    expect(sessionDecryptions).toBe(decryptionsAfterAcceptance);
    const conflictingWrapper = encodeRoomMessageV1({ roomId: room, senderIdentityReference: await remoteCommitment(),
        recipientIdentityReference: own.ownFingerprint, eventId: '34343434-3434-4434-8434-343434343434', kind: 'text',
        payload: new TextEncoder().encode('conflicting replay content') });
    decryptedBytes = new Uint8Array([1, 1, ...conflictingWrapper]);
    const conflictingEnvelope: EncryptedEnvelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: 0, ciphertext: 'opaque-replay-cap-conflict' }) } };
    await expect(receiveDecision(afterAbortedMigrationRestart, conflictingEnvelope, remoteAddress)).resolves.toEqual({ outcome: 'permanent-rejection', reasonClass: 'authenticated-invalid' });
    expect(JSON.parse(new TextDecoder().decode((await storage.read('product-messages', room))!))).toHaveLength(2);
    expect(consumer).toHaveBeenCalledTimes(3);
    await afterAbortedMigrationRestart.close();

    const afterMigrationRestart = new ModernConversation(storage, loader, fakeTransport().transport);
    await afterMigrationRestart.connect(room, key(9), remoteAddress, await remoteCommitment(), consumer);
    await expect(receiveDecision(afterMigrationRestart, unknownAtCap, remoteAddress)).resolves.toEqual({ outcome: 'accepted' });
    expect(consumer).toHaveBeenCalledTimes(3);
    expect(await readReplayEntries(storage, 'modern-seen-m1-v1', room)).toHaveLength(20_001);
    await afterMigrationRestart.close();
});

it('maps a strict authenticated legacy frame to terminal unsupported-message without acceptance', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const storage = new Storage();
    const delivered = jest.fn(messageAcceptance(storage));
    const conversation = new ModernConversation(storage, loader, fakeTransport(false, 0, false, true).transport);
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), delivered);
    await seedVerifiedContact(storage, remoteAddress);
    await conversation.verifyContact(true);
    decryptedBytes = new Uint8Array([1, 1, ...new TextEncoder().encode('legacy but authenticated')]);
    const envelope: EncryptedEnvelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: 0, ciphertext: 'opaque-strict-legacy' }) } };

    await expect(receiveDecision(conversation, envelope, remoteAddress)).resolves.toEqual({ outcome: 'permanent-rejection', reasonClass: 'unsupported-message' });
    expect(delivered).not.toHaveBeenCalled();
    expect(await storage.read('modern-seen-m1-v1', room)).toBeUndefined();
    await conversation.close();
});

it('keeps an authenticated future room-wrapper version retryable without durable acceptance', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const storage = new Storage();
    const delivered = jest.fn(messageAcceptance(storage));
    const conversation = new ModernConversation(storage, loader, fakeTransport().transport);
    const own = await conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), delivered);
    const futureVersion = encodeRoomMessageV1({ roomId: room, senderIdentityReference: await remoteCommitment(),
        recipientIdentityReference: own.ownFingerprint, eventId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', kind: 'text',
        payload: new TextEncoder().encode('recover after software upgrade') });
    futureVersion[new TextEncoder().encode('K3NCRYPT/ROOM-MESSAGE\0').byteLength] = 2;
    decryptedBytes = new Uint8Array([1, 1, ...futureVersion]);
    const envelope: EncryptedEnvelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: 0, ciphertext: 'authenticated-future-wrapper' }) } };
    const accountBefore = await storage.read('vodozemac-account', 'local');

    await expect(receiveDecision(conversation, envelope, remoteAddress)).resolves.toEqual({ outcome: 'retryable' });
    expect(await storage.read('vodozemac-account', 'local')).toEqual(accountBefore);
    expect(await storage.read('vodozemac-session', room)).toBeUndefined();
    expect(await storage.read('product-messages', room)).toBeUndefined();
    expect(await storage.read('modern-seen-m1-v1', room)).toBeUndefined();
    expect(delivered).not.toHaveBeenCalled();
    await conversation.close();
});

it('quarantines a poisoned envelope as a visible marker and keeps delivering later messages', async () => {
    // 2026-11-27: one stored message failed to decrypt on every attempt and held back the whole chat.
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const initial = new ModernConversation(storage, loader, fakeTransport().transport);
    await initial.connect(room, key(9), remoteAddress, await remoteCommitment());
    await initial.send('establish the existing session');
    await initial.acceptDelivery('relay-1');
    await initial.close();
    const received: string[] = [];
    const conversation = new ModernConversation(storage, loader, fakeTransport().transport);
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), messageAcceptance(storage, received));
    const envelope = (ciphertext: string): EncryptedEnvelope => ({ version: 2, strategy: 'vodozemac-olm-v1',
        data: { version: 1, olmMessage: JSON.stringify({ version: 1, message_type: 0, ciphertext }) } });
    poisonedCiphertext = 'poisoned-envelope';
    try {
        for (let attempt = 1; attempt < UNDECRYPTABLE_ATTEMPTS; attempt += 1) {
            await expect(receiveDecision(conversation, envelope('poisoned-envelope'), remoteAddress)).resolves.toEqual({ outcome: 'retryable' });
        }
        const sessionBefore = await storage.read('vodozemac-session', room);
        await expect(receiveDecision(conversation, envelope('poisoned-envelope'), remoteAddress))
            .resolves.toEqual({ outcome: 'permanent-rejection', reasonClass: 'authenticated-invalid' });
        expect(await storage.read('vodozemac-session', room)).toEqual(sessionBefore);
        expect(received).toEqual([UNDECRYPTABLE_NOTICE]);
        // A later replay of the same envelope is a duplicate, never a second marker.
        await expect(receiveDecision(conversation, envelope('poisoned-envelope'), remoteAddress)).resolves.toEqual({ outcome: 'accepted' });

        for (const n of [1, 2, 3]) {
            await expect(receiveDecision(conversation, envelope(`good-${n}`), remoteAddress)).resolves.toEqual({ outcome: 'accepted' });
        }
        expect(received).toEqual([UNDECRYPTABLE_NOTICE, 'restored established message', 'restored established message', 'restored established message']);
    } finally {
        poisonedCiphertext = undefined;
        await conversation.close();
    }
});

it('keeps unauthenticated malformed Olm ciphertext retryable without exposing a rejection class', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const conversation = new ModernConversation(new Storage(), loader, fakeTransport().transport);
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment());
    const malformed: EncryptedEnvelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1, olmMessage: 'not-an-olm-message' } };

    await expect(receiveDecision(conversation, malformed, remoteAddress)).resolves.toEqual({ outcome: 'retryable' });
    await conversation.close();
});

it('keeps an uncertain durable receive retryable and accepts it after storage recovers', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    const storage = new Storage();
    const received: string[] = [];
    const conversation = new ModernConversation(storage, loader, fakeTransport().transport);
    const own = await conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), messageAcceptance(storage, received));
    const wrapper = encodeRoomMessageV1({ roomId: room, senderIdentityReference: await remoteCommitment(),
        recipientIdentityReference: own.ownFingerprint, eventId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', kind: 'text',
        payload: new TextEncoder().encode('retry the same mailbox event') });
    const envelope: EncryptedEnvelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: 0, ciphertext: 'opaque-db-retry' }) } };
    storage.failNextCas = 'before';
    decryptedBytes = new Uint8Array([1, 1, ...wrapper]);

    await expect(receiveDecision(conversation, envelope, remoteAddress)).resolves.toEqual({ outcome: 'retryable' });
    expect(received).toEqual([]);
    expect(await storage.read('vodozemac-session', room)).toBeUndefined();
    expect(await storage.read('modern-seen-m1-v1', room)).toBeUndefined();
    decryptedBytes = new Uint8Array([1, 1, ...wrapper]);
    await expect(receiveDecision(conversation, envelope, remoteAddress)).resolves.toEqual({ outcome: 'accepted' });
    expect(received).toEqual(['retry the same mailbox event']);
    await conversation.close();
});

it('retains terminally rejected sender intent, suppresses automatic retry, and never upgrades it to accepted', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const relay = fakeTransport(false, 0, true, false, 1);
    const conversation = new ModernConversation(storage, loader, relay.transport);
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment());
    await seedVerifiedContact(storage, remoteAddress);
    const updates: string[] = [];
    conversation.onDeliveryUpdate((clientId, state) => updates.push(`${clientId}:${state}`));
    const clientId = await conversation.sendWithReceipt('terminally rejected message');

    expect(await conversation.isTerminallyRejected(clientId)).toBe(true);
    expect(updates).toEqual([`${clientId}:rejected`]);
    expect(relay.sent).toHaveLength(1);
    await conversation.retryPending();
    await conversation.acceptDelivery('relay-1');
    expect(relay.sent).toHaveLength(1);
    expect(await conversation.isTerminallyRejected(clientId)).toBe(true);
    expect(updates).toEqual([`${clientId}:rejected`]);
    const outbox = JSON.parse(new TextDecoder().decode((await storage.read('modern-outbox', room))!)) as Array<Record<string, unknown>>;
    expect(outbox).toEqual([expect.objectContaining({ clientId, terminallyRejected: true })]);
    await conversation.close();
});


it('unavailable durable peer authority blocks restoration without deleting pinned identity or history', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const first = new ModernConversation(storage, loader, fakeTransport().transport);
    await first.connect(room, key(9), remoteAddress, await remoteCommitment());
    await first.sendWithReceipt('synthetic history', sentHistoryUpdate(storage, 'synthetic history'));
    await first.acceptDelivery('relay-1');
    await first.verifyContact(true);
    await first.close(false);
    const before = await Promise.all([
        storage.read('contact-identity', remoteAddress), storage.read('conversation-protocol', room),
        storage.read('vodozemac-session', room), storage.read('product-messages', room),
    ]);
    expect(await new ContactIdentityRegistry(storage).get(remoteAddress, false)).toMatchObject({ verification: 'verified' });
    const missingPrekey = Object.assign(new Error('Pre-key bundle unavailable'), { status: 404 });
    jest.mocked(fetchVodozemacBundle).mockImplementation(async (_room, _cap, address) => { if (address === remoteAddress) throw missingPrekey; return bundle; });
    jest.mocked(fetchAuthenticatedRoutingIdentity).mockRejectedValue(missingPrekey);
    const transport = fakeTransport();
    const restarted = new ModernConversation(storage, loader, transport.transport);
    try {
        await expect(restarted.connect(room, key(9), remoteAddress, await remoteCommitment())).rejects.toBe(missingPrekey);
        expect(jest.mocked(fetchVodozemacBundle).mock.calls.at(-1)).toEqual([room, key(9), remoteAddress]);
        expect(await Promise.all([
            storage.read('contact-identity', remoteAddress), storage.read('conversation-protocol', room),
            storage.read('vodozemac-session', room), storage.read('product-messages', room),
        ])).toEqual(before);
        expect(transport.sent).toHaveLength(0);
    } finally { await restarted.close(false); }
});


it.each([404, 503])('preserves established-contact lookup HTTP %s on the own address without inventing invitation expiry', async status => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const first = new ModernConversation(storage, loader, fakeTransport().transport);
    await first.connect(room, key(9), remoteAddress, await remoteCommitment());
    await first.sendWithReceipt('synthetic history', sentHistoryUpdate(storage, 'synthetic history'));
    await first.acceptDelivery('relay-1'); await first.verifyContact(true); await first.close(false);
    const pinned = await storage.read('contact-identity', remoteAddress);
    const sessionBefore = await storage.read('vodozemac-session', room);
    const failure = Object.assign(new Error(status === 404 ? 'Pre-key bundle unavailable' : 'service unavailable'), { status });
    jest.mocked(fetchVodozemacBundle).mockImplementation(async (_room, _proof, address) => {
        if (address === localAddress) throw failure;
        return bundle;
    });
    jest.mocked(replenishAuthenticatedPrekeys).mockRejectedValue(failure);
    const transport = fakeTransport(); const restarted = new ModernConversation(storage, loader, transport.transport);
    try {
        await expect(restarted.connect(room, key(9), remoteAddress, await remoteCommitment())).rejects.toBe(failure);
        expect(await storage.read('contact-identity', remoteAddress)).toEqual(pinned);
        expect(await storage.read('vodozemac-session', room)).toEqual(sessionBefore);
        expect(transport.sent).toHaveLength(0);
    } finally { await restarted.close(false); }
});

it('retries a temporary prekey failure with the same pinned identity and existing session, without new publication or verification', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const first = new ModernConversation(storage, loader, fakeTransport().transport);
    await first.connect(room, key(9), remoteAddress, await remoteCommitment());
    await first.sendWithReceipt('saved synthetic history', sentHistoryUpdate(storage, 'saved synthetic history'));
    await first.acceptDelivery('relay-1'); await first.verifyContact(true); await first.close(false);
    const pinned = await storage.read('contact-identity', remoteAddress);
    const history = await storage.read('product-messages', room);
    jest.mocked(fetchVodozemacBundle).mockImplementation(async (_room, _cap, address) => { if (address === remoteAddress) throw Object.assign(new Error('Pre-key bundle unavailable'), { status: 404 }); return bundle; });
    jest.mocked(fetchAuthenticatedRoutingIdentity).mockRejectedValue(Object.assign(new Error('Routing authority unavailable'), { status: 404 }));
    const failed = new ModernConversation(storage, loader, fakeTransport().transport);
    await expect(failed.connect(room, key(9), remoteAddress, await remoteCommitment())).rejects.toMatchObject({ status: 404 });
    await failed.close(false);
    // Availability returns for the original authenticated binding. No new address/identity is published.
    jest.clearAllMocks();
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(renewVodozemacBundle).mockResolvedValue(undefined);
    const recovered = new ModernConversation(storage, loader, fakeTransport().transport);
    try {
        await recovered.connect(room, key(9), remoteAddress, await remoteCommitment());
        expect(recovered.hasEstablishedSession()).toBe(true);
        expect(await recovered.getContact()).toMatchObject({ verification: 'verified', changeStatus: 'unchanged' });
        expect(await storage.read('contact-identity', remoteAddress)).toEqual(pinned);
        expect(await storage.read('product-messages', room)).toEqual(history);
        expect(publishVodozemacBundle).not.toHaveBeenCalled();
        expect(claimVodozemacOneTimeKey).not.toHaveBeenCalled();
        expect(renewVodozemacBundle).toHaveBeenCalledWith(room, key(9), localAddress, 'r'.repeat(43), expect.any(Object));
    } finally { await recovered.close(false); }
});


it('reports persisted relay acceptance before recipient acceptance, retaining exact queued ciphertext', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const relay = fakeTransport(false, 0, true, false, 0);
    const conversation = new ModernConversation(storage, loader, relay.transport);
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment());
    await seedVerifiedContact(storage, remoteAddress);
    const updates: string[] = [];
    conversation.onDeliveryUpdate((clientId, state) => updates.push(`${clientId}:${state}`));
    const clientId = await conversation.sendWithReceipt('synthetic offline recipient');
    expect(updates).toEqual([`${clientId}:stored`]);
    const pending = JSON.parse(new TextDecoder().decode((await storage.read('modern-outbox', room))!));
    expect(pending).toEqual([expect.objectContaining({ clientId, relayId: 'relay-1' })]);
    expect(pending[0].envelope).toEqual(relay.sent[0]);
    await conversation.acceptDelivery('relay-1');
    expect(updates).toEqual([`${clientId}:stored`, `${clientId}:accepted`]);
    expect(JSON.parse(new TextDecoder().decode((await storage.read('modern-outbox', room))!))).toEqual([]);
    await conversation.close();
});

it('does not report Sent if the relay receipt cannot be durably correlated locally', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage();
    const relay = fakeTransport(false, 0, true);
    const conversation = new ModernConversation(storage, loader, relay.transport);
    await conversation.connect(room, key(9), remoteAddress, await remoteCommitment());
    await seedVerifiedContact(storage, remoteAddress);
    const updates: string[] = [];
    conversation.onDeliveryUpdate((clientId, state) => updates.push(`${clientId}:${state}`));
    const write = storage.write.bind(storage);
    const failure = jest.spyOn(storage, 'write').mockImplementation(async (type, id, bytes) => {
        if (type === 'modern-outbox') throw new Error('simulated receipt persistence failure');
        return write(type, id, bytes);
    });
    const clientId = await conversation.sendWithReceipt('synthetic uncertain relay receipt');
    expect(updates).toEqual([]);
    const pending = JSON.parse(new TextDecoder().decode((await storage.read('modern-outbox', room))!));
    expect(pending).toEqual([expect.objectContaining({ clientId })]);
    expect(pending[0].relayId).toBeUndefined();
    expect(pending[0].envelope).toEqual(relay.sent[0]);
    failure.mockRestore();
    await conversation.retryPending();
    expect(updates).toEqual([`${clientId}:stored`]);
    expect(relay.sent[1]).toEqual(relay.sent[0]);
    await conversation.close();
});

 it.each(['established', 'forged-signature', 'missing-pin', 'pending-introduction'])('expired invitation restoration requires intact accepted authority: %s', async scenario => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage(); const invitation = await signedInvitation();
    const transport = fakeTransport(false, 0, false, true); let first!: ModernConversation;
    transport.setBeforeSubmitReturns(async id => first.acceptDelivery(id));
    first = new ModernConversation(storage, loader, transport.transport);
    await first.connect(room,key(9),remoteAddress,await remoteCommitment(),undefined,undefined,undefined,{sendJoinIntroduction:true,invitation});
    await first.verifyContact(true); await first.close(false);
    const pinned = await storage.read('contact-identity',remoteAddress);
    expect(JSON.parse(new TextDecoder().decode((await storage.read('conversation-join-introduction',room))!)).state).toBe('ESTABLISHED');
    if (scenario === 'forged-signature') invitation.signature = 'A'.repeat(86);
    if (scenario === 'missing-pin') await storage.delete('contact-identity',remoteAddress);
    if (scenario === 'pending-introduction') {
      const record = JSON.parse(new TextDecoder().decode((await storage.read('conversation-join-introduction',room))!));
      await storage.write('conversation-join-introduction',room,new TextEncoder().encode(JSON.stringify({...record,state:'PENDING_REMOTE'})).buffer);
    }
    const clock = jest.spyOn(Date,'now').mockReturnValue(invitation.expiresAt+1);
    const restarted = new ModernConversation(storage,loader,fakeTransport().transport);
    try {
      const operation = restarted.connect(room,key(9),remoteAddress,await remoteCommitment(),undefined,undefined,undefined,{invitation});
      if (scenario === 'established') {
        await operation; expect(restarted.hasEstablishedSession()).toBe(true);
        expect(await storage.read('contact-identity',remoteAddress)).toEqual(pinned);
      } else {
        await expect(operation).rejects.toThrow(/signed invitation/);
        if (scenario === 'missing-pin') expect(await storage.read('contact-identity',remoteAddress)).toBeUndefined();
      }
    } finally { clock.mockRestore(); await restarted.close(false); }
});

it.each([false, true])('restores a pinned session after temporary prekey cleanup without recreating trust (own publication missing: %s)', async ownMissing => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
    jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage(), first = new ModernConversation(storage, loader, fakeTransport().transport);
    await first.connect(room, key(9), remoteAddress, await remoteCommitment());
    await first.sendWithReceipt('retained history', sentHistoryUpdate(storage, 'retained history'));
    await first.acceptDelivery('relay-1'); await first.verifyContact(true); await first.close(false);
    const pin = await storage.read('contact-identity', remoteAddress), history = await storage.read('product-messages', room);
    jest.clearAllMocks();
    jest.mocked(fetchVodozemacBundle).mockImplementation(async (_room, _cap, address) => {
        if (address === remoteAddress || ownMissing) throw Object.assign(new Error('Temporary keys expired'), { status: 404 }); return bundle;
    });
    jest.mocked(fetchAuthenticatedRoutingIdentity).mockResolvedValue(bundle.identity);
    jest.mocked(replenishAuthenticatedPrekeys).mockResolvedValue(undefined);
    const restored = new ModernConversation(storage, loader, fakeTransport().transport);
    try {
        await restored.connect(room, key(9), remoteAddress, await remoteCommitment());
        expect(restored.hasEstablishedSession()).toBe(true);
        expect(await restored.getContact()).toMatchObject({ verification: 'verified', changeStatus: 'unchanged' });
        expect(await storage.read('contact-identity', remoteAddress)).toEqual(pin);
        expect(await storage.read('product-messages', room)).toEqual(history);
        expect(fetchAuthenticatedRoutingIdentity).toHaveBeenCalledWith(room, key(9), remoteAddress, expect.objectContaining({ participant: localAddress, routingProof: 'r'.repeat(43) }));
        expect(publishVodozemacBundle).not.toHaveBeenCalled(); expect(claimVodozemacOneTimeKey).not.toHaveBeenCalled();
        if (ownMissing) expect(replenishAuthenticatedPrekeys).toHaveBeenCalledWith(room, key(9), localAddress, expect.any(Object), expect.any(Object));
    } finally { await restored.close(false); }
});

it('rejects a changed durable peer identity instead of replacing the existing pin', async () => {
    jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
    jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle); jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
    const storage = new Storage(), first = new ModernConversation(storage, loader, fakeTransport().transport);
    await first.connect(room, key(9), remoteAddress, await remoteCommitment()); await first.sendWithReceipt('history'); await first.acceptDelivery('relay-1'); await first.verifyContact(true); await first.close(false);
    const pin = await storage.read('contact-identity', remoteAddress);
    jest.mocked(fetchVodozemacBundle).mockImplementation(async (_room, _cap, address) => { if (address === remoteAddress) throw Object.assign(new Error('Expired'), { status: 404 }); return bundle; });
    jest.mocked(fetchAuthenticatedRoutingIdentity).mockResolvedValue({ ...bundle.identity, curve25519: key(19) });
    const restored = new ModernConversation(storage, loader, fakeTransport().transport);
    try { await expect(restored.connect(room, key(9), remoteAddress, await remoteCommitment())).rejects.toThrow('pinned contact'); expect(await storage.read('contact-identity', remoteAddress)).toEqual(pin); }
    finally { await restored.close(false); }
});

describe('K3-307 automatic session repair (receiver)', () => {
    it('sends no request while the off switch is used', async () => {
        sessionRepairRollout.sendRequests = false;
        try {
            const { conversation, requestSessionRepair } = await establishedChecked();
            poisonedCiphertext = 'poisoned';
            try {
                await receiveDecision(conversation, envelope('poisoned-lost', 1), remoteAddress);
                await new Promise((resolve) => setTimeout(resolve, 0));
                expect(requestSessionRepair).not.toHaveBeenCalled();
            } finally { poisonedCiphertext = undefined; await conversation.close(); }
        } finally { sessionRepairRollout.sendRequests = true; }
    });
    const envelope = (ciphertext: string, messageType: 0 | 1): EncryptedEnvelope => ({ version: 2, strategy: 'vodozemac-olm-v1',
        data: { version: 1, olmMessage: JSON.stringify({ version: 1, message_type: messageType, ciphertext }) } });
    const establishedChecked = async () => {
        jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
        jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
        jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
        const storage = new Storage();
        const initial = new ModernConversation(storage, loader, fakeTransport().transport);
        await initial.connect(room, key(9), remoteAddress, await remoteCommitment());
        await initial.send('establish the existing session');
        await initial.acceptDelivery('relay-1');
        await initial.verifyContact(true);
        await initial.close();
        const received: string[] = [];
        const notes: string[] = [];
        const fake = fakeTransport();
        const requestSessionRepair = jest.fn(async () => true);
        Object.assign(fake.transport, { requestSessionRepair, onSessionRepairRequested: () => undefined,
            peerSupportsFeature: (feature: string) => feature === 'session-repair-auth-v1' });
        const conversation = new ModernConversation(storage, loader, fake.transport);
        await conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), messageAcceptance(storage, received));
        conversation.onSessionRepaired((note) => notes.push(note));
        return { storage, conversation, received, notes, requestSessionRepair };
    };

    it('K3-308 test builds only: the test hook sends a request signed with this device key; without the flag nothing is sent', async () => {
        const { conversation, requestSessionRepair } = await establishedChecked();
        const diagnostics = globalThis as typeof globalThis & { __K3NCRYPT_TEST_ONLY_DIAGNOSTICS__?: boolean; __k3ncryptRequestSignedSessionRepair?: () => Promise<boolean> };
        try {
            await expect(conversation.testOnlyRequestSignedSessionRepair()).resolves.toBe(false);
            expect(requestSessionRepair).not.toHaveBeenCalled();
            diagnostics.__K3NCRYPT_TEST_ONLY_DIAGNOSTICS__ = true;
            await expect(conversation.testOnlyRequestSignedSessionRepair()).resolves.toBe(true);
            const [, request] = requestSessionRepair.mock.calls[0] as unknown as [unknown, { canonicalUnsignedJson: string; signature: string }];
            expect(Object.keys(request).sort()).toEqual(['canonicalUnsignedJson', 'signature']);
            const fields = parseRepairRequest(request.canonicalUnsignedJson)!;
            expect(fields).toMatchObject({ roomId: room, targetRoutingId: remoteAddress });
            expect(fields.expiresAt - fields.createdAt).toBe(5 * 60_000);
            expect(cryptoVerify(null, Buffer.from(request.canonicalUnsignedJson), localSigningPair.publicKey, Buffer.from(request.signature, 'base64url'))).toBe(true);
        } finally {
            delete diagnostics.__K3NCRYPT_TEST_ONLY_DIAGNOSTICS__; delete diagnostics.__k3ncryptRequestSignedSessionRepair;
            await conversation.close();
        }
    });

    it('K3-308 test builds only (rows 3, 4): bad-signature, unsigned and repeat-last modes send exactly those requests', async () => {
        const { conversation, requestSessionRepair } = await establishedChecked();
        const diagnostics = globalThis as typeof globalThis & { __K3NCRYPT_TEST_ONLY_DIAGNOSTICS__?: boolean; __k3ncryptRequestSignedSessionRepair?: unknown };
        type Sent = { canonicalUnsignedJson: string; signature: string } | undefined;
        const sent = (n: number) => (requestSessionRepair.mock.calls[n] as unknown as [unknown, Sent])[1];
        const verifies = (request: { canonicalUnsignedJson: string; signature: string }) =>
            cryptoVerify(null, Buffer.from(request.canonicalUnsignedJson), localSigningPair.publicKey, Buffer.from(request.signature, 'base64url'));
        diagnostics.__K3NCRYPT_TEST_ONLY_DIAGNOSTICS__ = true;
        try {
            // Nothing sent yet: repeat-last has nothing to repeat.
            await expect(conversation.testOnlyRequestSignedSessionRepair({ mode: 'repeat-last' })).resolves.toBe(false);
            expect(requestSessionRepair).not.toHaveBeenCalled();
            await expect(conversation.testOnlyRequestSignedSessionRepair({ mode: 'bad-signature' })).resolves.toBe(true);
            const bad = sent(0)!;
            expect(parseRepairRequest(bad.canonicalUnsignedJson)).toMatchObject({ roomId: room, targetRoutingId: remoteAddress });
            expect(Buffer.from(bad.signature, 'base64url')).toHaveLength(64);
            expect(verifies(bad)).toBe(false);
            await expect(conversation.testOnlyRequestSignedSessionRepair({ mode: 'unsigned' })).resolves.toBe(true);
            expect(sent(1)).toBeUndefined();
            await expect(conversation.testOnlyRequestSignedSessionRepair({ mode: 'valid' })).resolves.toBe(true);
            const valid = sent(2)!;
            expect(verifies(valid)).toBe(true);
            await expect(conversation.testOnlyRequestSignedSessionRepair({ mode: 'repeat-last' })).resolves.toBe(true);
            expect(sent(3)).toEqual(valid); // the very same bytes: same nonce, same signature
            await expect(conversation.testOnlyRequestSignedSessionRepair({ mode: 'nonsense' as never })).resolves.toBe(false);
            expect(requestSessionRepair).toHaveBeenCalledTimes(4);
        } finally {
            delete diagnostics.__K3NCRYPT_TEST_ONLY_DIAGNOSTICS__; delete diagnostics.__k3ncryptRequestSignedSessionRepair;
            await conversation.close();
        }
    });

    it('K3-308 test builds only: in a production build every mode is off, even with the flag set', async () => {
        const diagnostics = globalThis as typeof globalThis & { __K3NCRYPT_TEST_ONLY_DIAGNOSTICS__?: boolean; __k3ncryptRequestSignedSessionRepair?: unknown };
        const before = process.env.NODE_ENV;
        const { conversation, requestSessionRepair } = await establishedChecked();
        diagnostics.__K3NCRYPT_TEST_ONLY_DIAGNOSTICS__ = true;
        // The hook and every mode go through testDiagnosticsEnabled(), which is false whenever NODE_ENV is production
        // (the production web bundle replaces NODE_ENV with "production" at build time).
        process.env.NODE_ENV = 'production';
        try {
            for (const mode of ['valid', 'bad-signature', 'unsigned', 'repeat-last'] as const) {
                await expect(conversation.testOnlyRequestSignedSessionRepair({ mode })).resolves.toBe(false);
            }
            expect(requestSessionRepair).not.toHaveBeenCalled();
        } finally {
            process.env.NODE_ENV = before;
            delete diagnostics.__K3NCRYPT_TEST_ONLY_DIAGNOSTICS__; delete diagnostics.__k3ncryptRequestSignedSessionRepair;
            await conversation.close();
        }
    });

    it('K3-308 test builds only: after the signed request the contact\'s fresh pre-key session is accepted (rows 2, 4, 6); the hook goes on close', async () => {
        const diagnostics = globalThis as typeof globalThis & { __K3NCRYPT_TEST_ONLY_DIAGNOSTICS__?: boolean; __k3ncryptRequestSignedSessionRepair?: () => Promise<boolean> };
        diagnostics.__K3NCRYPT_TEST_ONLY_DIAGNOSTICS__ = true;
        const { conversation, notes } = await establishedChecked();
        poisonedCiphertext = 'poisoned'; // the active session cannot open the contact's fresh session
        try {
            expect(typeof diagnostics.__k3ncryptRequestSignedSessionRepair).toBe('function');
            await expect(diagnostics.__k3ncryptRequestSignedSessionRepair!()).resolves.toBe(true);
            const before = inboundSessionCreations;
            await expect(receiveDecision(conversation, envelope('poisoned-fresh-after-honour', 0), remoteAddress)).resolves.toEqual({ outcome: 'accepted' });
            expect(inboundSessionCreations).toBe(before + 1);
            expect(notes).toEqual(['Secure session renewed']);
            await conversation.close();
            expect(diagnostics.__k3ncryptRequestSignedSessionRepair).toBeUndefined();
        } finally {
            poisonedCiphertext = undefined; delete diagnostics.__K3NCRYPT_TEST_ONLY_DIAGNOSTICS__; delete diagnostics.__k3ncryptRequestSignedSessionRepair;
            await conversation.close().catch(() => undefined);
        }
    });

    it('a dropped first message asks for repair, the fresh session from the same checked key is accepted, and later messages decrypt', async () => {
        const { conversation, received, notes, requestSessionRepair } = await establishedChecked();
        poisonedCiphertext = 'poisoned';
        try {
            await expect(receiveDecision(conversation, envelope('poisoned-lost', 1), remoteAddress)).resolves.toEqual({ outcome: 'retryable' });
            for (let n = 0; n < 200 && requestSessionRepair.mock.calls.length === 0; n += 1) await new Promise((resolve) => setTimeout(resolve, 5));
            expect(requestSessionRepair).toHaveBeenCalledTimes(1);
            const [, request] = requestSessionRepair.mock.calls[0] as unknown as [unknown, { canonicalUnsignedJson: string; signature: string }];
            expect(cryptoVerify(null, Buffer.from(request.canonicalUnsignedJson), localSigningPair.publicKey, Buffer.from(request.signature, 'base64url'))).toBe(true);
            const before = inboundSessionCreations;
            await expect(receiveDecision(conversation, envelope('poisoned-fresh-prekey', 0), remoteAddress)).resolves.toEqual({ outcome: 'accepted' });
            expect(inboundSessionCreations).toBe(before + 1);
            expect(notes).toEqual(['Secure session renewed']);
            expect(await conversation.getContact()).toMatchObject({ verification: 'verified', changeStatus: 'unchanged' });
            await expect(receiveDecision(conversation, envelope('good-after-repair', 1), remoteAddress)).resolves.toEqual({ outcome: 'accepted' });
            expect(received).toEqual(['android first message', 'restored established message']);
        } finally { poisonedCiphertext = undefined; await conversation.close(); }
    });

    it('a fresh session signed by a different identity key goes to the identity-change check, never auto-accepted', async () => {
        const { conversation, notes } = await establishedChecked();
        poisonedCiphertext = 'poisoned';
        try {
            await receiveDecision(conversation, envelope('poisoned-lost', 1), remoteAddress);
            const otherSigner = generateKeyPairSync('ed25519');
            jest.mocked(fetchVodozemacBundle).mockResolvedValue({ ...bundle, identity: { curve25519: key(11), ed25519: rawEd25519Public(otherSigner) } });
            const before = inboundSessionCreations;
            await expect(receiveDecision(conversation, envelope('poisoned-fresh-prekey', 0), remoteAddress))
                .resolves.toEqual({ outcome: 'permanent-rejection', reasonClass: 'identity-changed' });
            expect(inboundSessionCreations).toBe(before);
            expect(notes).toEqual([]);
        } finally { poisonedCiphertext = undefined; await conversation.close(); }
    });

    it('a fresh session delivered twice never opens its own window (independent check finding 3)', async () => {
        const { conversation, notes, requestSessionRepair } = await establishedChecked();
        poisonedCiphertext = 'poisoned';
        try {
            const before = inboundSessionCreations;
            for (let attempt = 0; attempt < 3; attempt += 1) {
                await receiveDecision(conversation, envelope('poisoned-fresh-prekey', 0), remoteAddress);
            }
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(inboundSessionCreations).toBe(before);
            expect(requestSessionRepair).not.toHaveBeenCalled();
            expect(notes).toEqual([]);
        } finally { poisonedCiphertext = undefined; await conversation.close(); }
    });

    it('without an open window (no undecryptable message first) a fresh session is not adopted', async () => {
        const { conversation, notes } = await establishedChecked();
        poisonedCiphertext = 'poisoned';
        try {
            const before = inboundSessionCreations;
            await expect(receiveDecision(conversation, envelope('poisoned-fresh-prekey', 0), remoteAddress)).resolves.toEqual({ outcome: 'retryable' });
            expect(inboundSessionCreations).toBe(before);
            expect(notes).toEqual([]);
        } finally { poisonedCiphertext = undefined; await conversation.close(); }
    });
});

describe('K3-308 session repair honour (ADR 0010 receiver rules 1-5, one transaction); sending switched off = release N', () => {
    beforeAll(() => { sessionRepairRollout.sendRequests = false; });
    afterAll(() => { sessionRepairRollout.sendRequests = true; });
    let nonceCounter = 0;
    const signedRequest = async (overrides: Partial<RepairRequestFields> = {}, signer = remoteSigningPair) => {
        const createdAt = Date.now();
        const fields: RepairRequestFields = { roomId: room, requesterRoutingId: remoteAddress, targetRoutingId: localAddress,
            requesterIdentityReference: await remoteCommitment(), nonce: `AAECAwQFBgcICQoLDA0O${String.fromCharCode(65 + Math.floor(nonceCounter / 26), 65 + (nonceCounter++ % 26))}`,
            createdAt, expiresAt: createdAt + 300_000, ...overrides };
        const canonicalUnsignedJson = canonicalRepairRequest(fields);
        return { fields, request: { canonicalUnsignedJson, signature: ed25519Sign(null, Buffer.from(canonicalUnsignedJson), signer.privateKey).toString('base64url') } };
    };
    const established = async (checked = true) => {
        jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
        jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
        jest.mocked(claimVodozemacOneTimeKey).mockResolvedValue(bundle.oneTimeKeys[0]);
        const storage = new Storage();
        const conversation = new ModernConversation(storage, loader, fakeTransport().transport);
        const received: string[] = [];
        await conversation.connect(room, key(9), remoteAddress, await remoteCommitment(), messageAcceptance(storage, received));
        await conversation.send('establish the existing session');
        await conversation.acceptDelivery('relay-1');
        if (checked) await conversation.verifyContact(true);
        const notes: string[] = [];
        conversation.onSessionRepaired((note) => notes.push(note));
        return { storage, conversation, notes, received };
    };
    const archived = async (storage: Storage) => JSON.parse(new TextDecoder().decode((await storage.read(SESSION_ARCHIVE_RECORD, room))!)) as Array<{ archivedAt: number; session: string }>;

    it('honours a signed request from the checked contact: archives (kept for inbound) and retires the session, uses the nonce, counts the repair', async () => {
        const { storage, conversation, notes } = await established();
        const sessionBefore = new Uint8Array((await storage.read('vodozemac-session', room))!);
        const { fields, request } = await signedRequest();
        const outboundBefore = outboundSessionCreations;
        await expect(conversation.honourSessionRepairRequest(request)).resolves.toBe(true);
        expect(conversation.hasEstablishedSession()).toBe(false);
        expect(notes).toEqual(['Secure session renewed']);
        const archive = await archived(storage);
        expect(archive).toHaveLength(1);
        expect(Buffer.from(archive[0].session, 'base64url')).toEqual(Buffer.from(sessionBefore));
        expect(new TextDecoder().decode((await storage.read(SESSION_REPAIR_REPLAY_RECORD, fields.nonce))!)).toBe(String(fields.expiresAt));
        await conversation.send('first message on the fresh session');
        expect(outboundSessionCreations).toBe(outboundBefore + 1);
        expect(await conversation.getContact()).toMatchObject({ verification: 'verified', changeStatus: 'unchanged' });
        await conversation.close();
    });

    it('ignores an unsigned, unchecked, wrongly signed or misaddressed request and keeps the session', async () => {
        const unchecked = await established(false);
        await expect(unchecked.conversation.honourSessionRepairRequest((await signedRequest()).request)).resolves.toBe(false);
        expect(unchecked.conversation.hasEstablishedSession()).toBe(true);
        await unchecked.conversation.close();
        const { conversation, storage, notes } = await established();
        const fetchesBefore = jest.mocked(fetchVodozemacBundle).mock.calls.length;
        await expect(conversation.honourSessionRepairRequest()).resolves.toBe(false);
        await expect(conversation.honourSessionRepairRequest({ canonicalUnsignedJson: '{', signature: 'a'.repeat(86) })).resolves.toBe(false);
        expect(jest.mocked(fetchVodozemacBundle).mock.calls.length).toBe(fetchesBefore); // no network read for junk
        await expect(conversation.honourSessionRepairRequest((await signedRequest({}, generateKeyPairSync('ed25519'))).request)).resolves.toBe(false);
        await expect(conversation.honourSessionRepairRequest((await signedRequest({ targetRoutingId: remoteAddress })).request)).resolves.toBe(false);
        await expect(conversation.honourSessionRepairRequest((await signedRequest({ roomId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' })).request)).resolves.toBe(false);
        expect(conversation.hasEstablishedSession()).toBe(true);
        expect(notes).toEqual([]);
        expect(await storage.read(SESSION_ARCHIVE_RECORD, room)).toBeUndefined();
        await conversation.close();
    });

    it('a replayed request is a no-op, and at most 3 repairs per hour', async () => {
        const { conversation, storage } = await established();
        const first = await signedRequest();
        await expect(conversation.honourSessionRepairRequest(first.request)).resolves.toBe(true);
        await conversation.send('fresh session 1');
        await expect(conversation.honourSessionRepairRequest(first.request)).resolves.toBe(false);
        expect(conversation.hasEstablishedSession()).toBe(true);
        for (let n = 2; n <= 3; n += 1) {
            await expect(conversation.honourSessionRepairRequest((await signedRequest()).request)).resolves.toBe(true);
            await conversation.send(`fresh session ${n}`);
        }
        const limited = await signedRequest();
        await expect(conversation.honourSessionRepairRequest(limited.request)).resolves.toBe(false);
        expect(conversation.hasEstablishedSession()).toBe(true);
        expect(await storage.read(SESSION_REPAIR_REPLAY_RECORD, limited.fields.nonce)).toBeUndefined(); // a limited request keeps its nonce unused
        expect((await archived(storage)).length).toBe(2); // newest 2 kept for inbound
        await conversation.close();
    });

    it('a replayed or limited request costs no network read', async () => {
        const { conversation } = await established();
        const first = await signedRequest();
        await expect(conversation.honourSessionRepairRequest(first.request)).resolves.toBe(true);
        await conversation.send('fresh session');
        const fetches = jest.mocked(fetchVodozemacBundle).mock.calls.length;
        await expect(conversation.honourSessionRepairRequest(first.request)).resolves.toBe(false);
        expect(jest.mocked(fetchVodozemacBundle).mock.calls.length).toBe(fetches);
        for (let n = 0; n < 2; n += 1) { await conversation.honourSessionRepairRequest((await signedRequest()).request); await conversation.send(`s${n}`); }
        const before = jest.mocked(fetchVodozemacBundle).mock.calls.length;
        await expect(conversation.honourSessionRepairRequest((await signedRequest()).request)).resolves.toBe(false);
        expect(jest.mocked(fetchVodozemacBundle).mock.calls.length).toBe(before);
        await conversation.close();
    });

    it('a forged stream cannot drive pinned-key reads: key-free checks first, then at most 6 reads an hour', async () => {
        const { conversation } = await established();
        const base = jest.mocked(fetchVodozemacBundle).mock.calls.length;
        await expect(conversation.honourSessionRepairRequest((await signedRequest({ roomId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' })).request)).resolves.toBe(false);
        expect(jest.mocked(fetchVodozemacBundle).mock.calls.length).toBe(base);
        const forger = generateKeyPairSync('ed25519');
        for (let n = 0; n < 6; n += 1) await expect(conversation.honourSessionRepairRequest((await signedRequest({}, forger)).request)).resolves.toBe(false);
        expect(jest.mocked(fetchVodozemacBundle).mock.calls.length).toBe(base + 6);
        await expect(conversation.honourSessionRepairRequest((await signedRequest()).request)).resolves.toBe(false); // capped
        expect(jest.mocked(fetchVodozemacBundle).mock.calls.length).toBe(base + 6);
        expect(conversation.hasEstablishedSession()).toBe(true);
        await conversation.close();
    });

    it('removing the contact removes the archive and the repair count', async () => {
        const { conversation, storage } = await established();
        await expect(conversation.honourSessionRepairRequest((await signedRequest()).request)).resolves.toBe(true);
        await conversation.close();
        await purgeRemovedConversation(storage, room, remoteAddress);
        expect(await storage.read(SESSION_ARCHIVE_RECORD, room)).toBeUndefined();
        expect(await storage.read('conversation-session-repair', room)).toBeUndefined();
    });

    it('a changed published key is never repaired', async () => {
        const { conversation } = await established();
        jest.mocked(fetchVodozemacBundle).mockResolvedValue({ ...bundle, identity: { ...bundle.identity, ed25519: rawEd25519Public(generateKeyPairSync('ed25519')) } });
        await expect(conversation.honourSessionRepairRequest((await signedRequest()).request)).resolves.toBe(false);
        expect(conversation.hasEstablishedSession()).toBe(true);
        await conversation.close();
    });

    const normal = (ciphertext: string): EncryptedEnvelope => ({ version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
        olmMessage: JSON.stringify({ version: 1, message_type: 1, ciphertext }) } });

    it('after honouring, a message the contact sent on the old session opens from the archive; it never becomes active', async () => {
        const { storage, conversation, received } = await established();
        await expect(conversation.honourSessionRepairRequest((await signedRequest()).request)).resolves.toBe(true);
        const archiveBefore = await archived(storage);
        archiveOnly.set('sent-before-the-request', 1); // the archived session (stored bytes start with 1)
        try {
            await expect(receiveDecision(conversation, normal('sent-before-the-request'), remoteAddress)).resolves.toEqual({ outcome: 'accepted' });
            expect(received).toEqual(['restored established message']);
            expect(conversation.hasEstablishedSession()).toBe(false);
            const archiveAfter = await archived(storage);
            expect(archiveAfter.map((item) => item.archivedAt)).toEqual(archiveBefore.map((item) => item.archivedAt));
        } finally { archiveOnly.clear(); await conversation.close(); }
    });

    it('with an active session that cannot open it, the archive opens it before any repair request or marker', async () => {
        const { storage, conversation, received } = await established();
        await expect(conversation.honourSessionRepairRequest((await signedRequest()).request)).resolves.toBe(true);
        await conversation.send('first message on the fresh session'); // a new active session (tag 0)
        archiveOnly.set('late-on-the-old-session', 1);
        const commits = jest.spyOn(storage, 'compareAndSwapRecords');
        try {
            await expect(receiveDecision(conversation, normal('late-on-the-old-session'), remoteAddress)).resolves.toEqual({ outcome: 'accepted' });
            expect(received).toEqual(['restored established message']);
            expect(conversation.hasEstablishedSession()).toBe(true);
            const types = commits.mock.calls.map((call) => call[0].map((update) => update.recordType));
            expect(types).toContainEqual(expect.arrayContaining([SESSION_ARCHIVE_RECORD]));
            expect(types.flat()).not.toContain('vodozemac-session'); // the archive advanced; the active session was not written
        } finally { archiveOnly.clear(); await conversation.close(); }
    });

    it('with no session, a normal message no archive opens is quarantined at once, never held as retryable', async () => {
        const { conversation, received } = await established();
        await expect(conversation.honourSessionRepairRequest((await signedRequest()).request)).resolves.toBe(true);
        archiveOnly.set('no-session-no-archive', 7); // no stored session has tag 7
        try {
            await expect(receiveDecision(conversation, normal('no-session-no-archive'), remoteAddress))
                .resolves.toEqual({ outcome: 'permanent-rejection', reasonClass: 'authenticated-invalid' });
            expect(received).toHaveLength(1); // the visible "could not be decrypted" marker
            expect(conversation.hasEstablishedSession()).toBe(false);
        } finally { archiveOnly.clear(); await conversation.close(); }
    });

    it('a pre-key message of a kept session is only read there, and only for a checked contact (K3-304)', async () => {
        const { storage, conversation, received } = await established();
        await expect(conversation.honourSessionRepairRequest((await signedRequest()).request)).resolves.toBe(true);
        const preKey = (ciphertext: string): EncryptedEnvelope => ({ version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1,
            olmMessage: JSON.stringify({ version: 1, message_type: 0, ciphertext }) } });
        archiveOnly.set('pre-key-of-the-kept-session', 1); archiveOnly.set('another', 1);
        try {
            await expect(receiveDecision(conversation, preKey('pre-key-of-the-kept-session'), remoteAddress)).resolves.toEqual({ outcome: 'accepted' });
            expect(received).toHaveLength(1);
            expect(conversation.hasEstablishedSession()).toBe(false);
            expect(await archived(storage)).toHaveLength(1);
            await conversation.unverifyContact();
            const loadsBefore = sessionLoads;
            await receiveDecision(conversation, preKey('another'), remoteAddress).catch(() => undefined);
            expect(sessionLoads).toBe(loadsBefore);
        } finally { archiveOnly.clear(); await conversation.close(); }
    });

    it('when no archived session opens it either, the usual path runs and the archive is untouched', async () => {
        const { storage, conversation, received } = await established();
        await expect(conversation.honourSessionRepairRequest((await signedRequest()).request)).resolves.toBe(true);
        await conversation.send('fresh');
        const archiveBefore = await storage.read(SESSION_ARCHIVE_RECORD, room);
        archiveOnly.set('nobody-opens-this', 7);
        try {
            await expect(receiveDecision(conversation, normal('nobody-opens-this'), remoteAddress)).resolves.toEqual({ outcome: 'retryable' });
            expect(received).toEqual([]);
            expect(Buffer.from((await storage.read(SESSION_ARCHIVE_RECORD, room))!)).toEqual(Buffer.from(archiveBefore!));
        } finally { archiveOnly.clear(); await conversation.close(); }
    });

    it('used nonces are pruned on connect once their window has passed', async () => {
        const storage = new Storage();
        await storage.write(SESSION_REPAIR_REPLAY_RECORD, 'AAECAwQFBgcICQoLDA0Ozz', new TextEncoder().encode(String(Date.now() - 6 * 60_000)).buffer as ArrayBuffer);
        await storage.write(SESSION_REPAIR_REPLAY_RECORD, 'AAECAwQFBgcICQoLDA0Oyy', new TextEncoder().encode(String(Date.now() - 4 * 60_000)).buffer as ArrayBuffer);
        jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
        jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
        const conversation = new ModernConversation(storage, loader, fakeTransport().transport);
        await conversation.connect(room, key(9), remoteAddress, await remoteCommitment());
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(await storage.read(SESSION_REPAIR_REPLAY_RECORD, 'AAECAwQFBgcICQoLDA0Ozz')).toBeUndefined();
        expect(await storage.read(SESSION_REPAIR_REPLAY_RECORD, 'AAECAwQFBgcICQoLDA0Oyy')).toBeDefined();
        await conversation.close();
    });
});

describe('registration of this browser while opening a chat', () => {
    it('a refused signup is an error, and the next attempt registers the same device instead of reporting a false success', async () => {
        const { bootstrapFirstDevice } = jest.requireMock('../devices/bootstrap') as { bootstrapFirstDevice: jest.Mock };
        jest.mocked(publishVodozemacBundle).mockResolvedValue({ address: localAddress, renewalProof: 'r'.repeat(43) });
        jest.mocked(fetchVodozemacBundle).mockResolvedValue(bundle);
        const storage = new Storage(); bootstrapFirstDevice.mockClear();
        // The relay gives no proof to a device it does not know.
        const proof = jest.spyOn(DeviceProofClient.prototype, 'acquire').mockRejectedValue(Object.assign(new Error('refused'), { status: 403 }));
        const open = async (): Promise<void> => {
            const conversation = new ModernConversation(storage, loader, fakeTransport().transport);
            try { await conversation.connect(room, key(9)); } finally { conversation.close(); }
        };
        bootstrapFirstDevice.mockRejectedValueOnce(Object.assign(new Error('Rate limit exceeded'), { status: 429 }));
        await expect(open()).rejects.toMatchObject({ status: 429 });
        await open();
        expect(bootstrapFirstDevice).toHaveBeenCalledTimes(2);
        expect(bootstrapFirstDevice.mock.calls[1][1].deviceId).toBe(bootstrapFirstDevice.mock.calls[0][1].deviceId);
        proof.mockClear(); await open(); // registered now: nothing more is asked
        expect(bootstrapFirstDevice).toHaveBeenCalledTimes(2); expect(proof).not.toHaveBeenCalled();
    });
});
