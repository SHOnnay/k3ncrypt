import { randomUUID, webcrypto } from 'crypto';
import { FileLedgerService, type FileLedger, type FileLedgerPersistence, type FileObjectWrite } from './fileLedger';
import { FILE_LIMITS as L, reservationBytes, type FileBinding, type WireObject } from '../../service/src/files/protocol';
import type { AuthenticatedContext } from '../security/authorizationContext';
Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
export class MemoryLedgers implements FileLedgerPersistence {
    records = new Map<string, FileLedger>();
    objects = new Map<string, WireObject>();
    async object(account: string, transferId: string, index: number): Promise<WireObject | undefined> { return this.objects.get(`${account}:${transferId}:${index}`); }
    async read(a: string): Promise<FileLedger | undefined> { const v = this.records.get(a); return v ? structuredClone(v) : undefined; }
    async locate(id: string): Promise<FileLedger | undefined> { return [...this.records.values()].find(v => v.transfers.some(f => f.context.transferId === id)); }
    async replace(before: FileLedger | undefined, after: FileLedger, object?: FileObjectWrite): Promise<boolean> { const v = this.records.get(after._id); if (v?.revision !== before?.revision) return false; this.records.set(after._id, structuredClone(after)); if (object) this.objects.set(`${after._id}:${object.transferId}:${object.index}`, structuredClone(object.value));
        for (const old of before?.transfers ?? []) if (old.reserved > 0 && !after.transfers.some(f => f.context.transferId === old.context.transferId && f.reserved > 0)) for (const key of this.objects.keys()) if (key.startsWith(`${after._id}:${old.context.transferId}:`)) this.objects.delete(key); return true; }
    async *accounts(): AsyncIterable<string> { for (const k of this.records.keys()) yield k; }
}
const alice = randomUUID(), bob = randomUUID(), mallory = randomUUID(), conversationId = randomUUID();
const fingerprint = (c: string): string => 'K3 ' + Array(10).fill(c.repeat(4)).join(' ') + ' ' + c.repeat(3);
const identities = new Map<string, string>([[alice, fingerprint('A')], [bob, fingerprint('B')], [mallory, fingerprint('M')]]);
const binding: FileBinding = { conversationId, senderParticipantId: alice, recipientParticipantId: bob, senderIdentityReference: fingerprint('A'), recipientIdentityReference: fingerprint('B') };
const auth = (id = alice): AuthenticatedContext => ({ sessionId: id, requestId: randomUUID(), participantId: id, conversationId, identityReference: identities.get(id), accountIdentityReference: id === alice ? 'account-alice' : 'account-bob', createdAt: 1, expiresAt: Number.MAX_SAFE_INTEGER, permissions: ['attachment:create', 'attachment:read', 'attachment:write', 'attachment:delete'], deviceTrust: { assertTrusted: async () => {} } });
const object = (size: number, nonce = 1): WireObject => ({ nonce: Buffer.alloc(12, nonce).toString('base64url'), ciphertext: Buffer.alloc(size, nonce).toString('base64url') });
let persistence: MemoryLedgers, service: FileLedgerService, now: number;
beforeEach(() => { now = Date.now(); persistence = new MemoryLedgers(); service = new FileLedgerService(persistence, async (c, p) => c === conversationId ? identities.get(p) : undefined, () => now); });
const create = (size = 1) => service.create(auth(), { version: 2, binding, fileSize: size });
test('V2 creation reserves exact conservative bytes; unknown/stripped version and invalid geometry rejected', async () => {
    const f = await create(); expect(f.version).toBe(2); expect(persistence.records.get('account-alice')!.transfers[0].reserved).toBe(reservationBytes(1, 1));
    for (const version of [undefined, 1, 3]) await expect(service.create(auth(), { version, binding, fileSize: 1 } as Parameters<FileLedgerService['create']>[1])).rejects.toThrow();
    for (const size of [0, -1, 1.5, L.MAX_FILE_SIZE + 1]) await expect(create(size)).rejects.toThrow();
});
test('Alice/Bob/Mallory: transfer secrecy grants no read/write/cancel/delete; substitutions denied', async () => {
    const f = await create(); const id = f.context.transferId;
    await expect(service.status(auth(bob), id)).resolves.toMatchObject({ state: 'incomplete' });
    await expect(service.status(auth(mallory), id)).rejects.toThrow('authorization');
    await expect(service.status({ ...auth(), conversationId: randomUUID() }, id)).rejects.toThrow('authorization');
    await expect(service.status({ ...auth(bob), identityReference: fingerprint('M') }, id)).rejects.toThrow('authorization');
    for (const peer of [bob, mallory]) { await expect(service.put(auth(peer), id, 0, object(17))).rejects.toThrow('authorization'); await expect(service.cancel(auth(peer), id)).rejects.toThrow('authorization'); await expect(service.complete(auth(peer), id)).rejects.toThrow('authorization'); }
    await expect(service.status(auth(), randomUUID())).rejects.toThrow('authorization');
    for (const change of [{ senderParticipantId: mallory }, { recipientIdentityReference: fingerprint('M') }, { conversationId: randomUUID() }, { senderIdentityReference: fingerprint('M') }]) await expect(service.create(auth(), { version: 2, binding: { ...binding, ...change }, fileSize: 1 })).rejects.toThrow('authorization');
});
test('geometry required at completion; duplicate concurrent objects do not double count; conflicts and nonce reuse fail', async () => {
    const f = await create(); const id = f.context.transferId; const reserve = persistence.records.get('account-alice')!.transfers[0].reserved;
    await expect(service.complete(auth(), id)).rejects.toThrow('incomplete');
    await service.put(auth(), id, 'manifest', object(80, 1));
    await Promise.all([service.put(auth(), id, 0, object(17, 2)), service.put(auth(), id, 0, object(17, 2))]);
    expect(persistence.records.get('account-alice')!.transfers[0].reserved).toBe(reserve);
    await expect(service.put(auth(), id, 0, object(17, 3))).rejects.toThrow('conflict');
    await expect(service.put(auth(), id, 'manifest', object(80, 2))).rejects.toThrow('conflict');
    await expect(service.put(auth(), id, 1, object(17))).rejects.toThrow('limits');
    expect((await service.complete(auth(), id)).state).toBe('available'); expect((await service.complete(auth(), id)).state).toBe('available');
    await expect(service.chunk(auth(bob), id, 0)).resolves.toEqual(object(17, 2));
    await expect(service.chunk(auth(), id, 0)).rejects.toThrow('authorization');
});
test('oversized chunks and manifests, active/stored/incomplete quotas are bounded across conversations', async () => {
    const f = await create(L.MAX_FILE_SIZE);
    await expect(service.put(auth(), f.context.transferId, 'manifest', object(L.MAX_METADATA_SIZE + 1))).rejects.toThrow('limits');
    await expect(service.put(auth(), f.context.transferId, 0, object(L.MAX_CHUNK_SIZE + 17))).rejects.toThrow('limits');
    await expect(create(2 * 1024 * 1024)).rejects.toThrow('quota');
    await service.cancel(auth(), f.context.transferId); await create(); await create(); await expect(create()).rejects.toThrow('quota');
});
test('cancellation is idempotent; stale mutations and download denied; quota freed but abandoned-upload tombstones bounded', async () => {
    const f = await create(); const id = f.context.transferId; await service.put(auth(), id, 0, object(17));
    await service.cancel(auth(), id); await service.cancel(auth(), id);
    expect(persistence.records.get('account-alice')!.transfers[0].reserved).toBe(0);
    await expect(service.put(auth(), id, 0, object(17))).rejects.toThrow('canceled'); await expect(service.chunk(auth(bob), id, 0)).rejects.toThrow('canceled');
    for (let n = 1; n < L.MAX_RECORDS; n++) { const next = await create(); await service.cancel(auth(), next.context.transferId); }
    await expect(create()).rejects.toThrow('quota');
});
test('service restart preserves incomplete bytes/accounting; cleanup expires/reclaims atomically and eventually removes tombstones', async () => {
    const f = await create(); await service.put(auth(), f.context.transferId, 0, object(17));
    service = new FileLedgerService(persistence, async () => fingerprint('A'), () => now);
    const status = await service.status(auth(), f.context.transferId); expect(status.state).toBe('incomplete'); expect(status.indices).toEqual([0]);
    await expect(service.complete(auth(), f.context.transferId)).rejects.toThrow('incomplete');
    now += L.TRANSFER_EXPIRY; await service.cleanup(); expect(persistence.records.get('account-alice')!.transfers[0]).toMatchObject({ state: 'expired', reserved: 0, chunks: {} });
    await expect(service.put(auth(), f.context.transferId, 0, object(17))).rejects.toThrow('expired');
    now += L.TRANSFER_EXPIRY; await service.cleanup(); expect(persistence.records.get('account-alice')!.transfers).toEqual([]);
});
test('status and verified chunk reads need no ledger write, including a write outage', async () => {
    const f = await create(); const id = f.context.transferId;
    await service.put(auth(), id, 'manifest', object(80, 1));
    await service.put(auth(), id, 0, object(17, 2)); await service.complete(auth(), id);
    const revision = persistence.records.get('account-alice')!.revision;
    const read = jest.spyOn(persistence, 'read');
    const write = jest.spyOn(persistence, 'replace').mockRejectedValue(new Error('simulated write outage'));
    await expect(service.status(auth(bob), id)).resolves.toMatchObject({ state: 'available' });
    await expect(service.chunk(auth(bob), id, 0)).resolves.toEqual(object(17, 2));
    expect(read).toHaveBeenCalledTimes(2); expect(write).not.toHaveBeenCalled();
    expect(persistence.records.get('account-alice')!.revision).toBe(revision);
    await expect(service.chunk(auth(mallory), id, 0)).rejects.toThrow('authorization');
    await expect(service.chunk({ ...auth(bob), deviceTrust: { assertTrusted: async () => { throw new Error('revoked'); } } }, id, 0)).rejects.toThrow('revoked');
});
test('read-only expiry projection never returns expired bytes and does not reclaim storage itself', async () => {
    const f = await create(); const id = f.context.transferId;
    await service.put(auth(), id, 'manifest', object(80, 1)); await service.put(auth(), id, 0, object(17, 2)); await service.complete(auth(), id);
    const before = structuredClone(persistence.records.get('account-alice'));
    now += L.TRANSFER_EXPIRY;
    await expect(service.status(auth(bob), id)).resolves.toMatchObject({ state: 'expired', indices: [] });
    await expect(service.chunk(auth(bob), id, 0)).rejects.toThrow('expired');
    expect(persistence.records.get('account-alice')).toEqual(before);
    await service.cleanup(); expect(persistence.records.get('account-alice')!.transfers[0].reserved).toBe(0);
});
test('concurrent download reads cannot exhaust mutation CAS retries or change revision', async () => {
    const f = await create(); const id = f.context.transferId;
    await service.put(auth(), id, 'manifest', object(80, 1)); await service.put(auth(), id, 0, object(17, 2)); await service.complete(auth(), id);
    const write = jest.spyOn(persistence, 'replace');
    await Promise.all(Array.from({ length: 40 }, () => service.chunk(auth(bob), id, 0)));
    expect(write).not.toHaveBeenCalled();
    await service.cancel(auth(), id);
    await expect(service.chunk(auth(bob), id, 0)).rejects.toThrow('canceled');
});
test('cancel committed during a delayed object read fences the stale ciphertext response', async () => {
    const f = await create(); const id = f.context.transferId;
    await service.put(auth(), id, 'manifest', object(80, 1)); await service.put(auth(), id, 0, object(17, 2)); await service.complete(auth(), id);
    let release!: () => void; let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    const original = persistence.object.bind(persistence);
    jest.spyOn(persistence, 'object').mockImplementation(async (...args) => { const value = await original(...args); started(); await gate; return value; });
    const reading = service.chunk(auth(bob), id, 0);
    await entered; await service.cancel(auth(), id); release();
    await expect(reading).rejects.toThrow('canceled');
});
test('expiry during a delayed object read fails closed without a ledger write', async () => {
    const f = await create(); const id = f.context.transferId;
    await service.put(auth(), id, 'manifest', object(80, 1)); await service.put(auth(), id, 0, object(17, 2)); await service.complete(auth(), id);
    const original = persistence.object.bind(persistence);
    jest.spyOn(persistence, 'object').mockImplementation(async (...args) => { const value = await original(...args); now += L.TRANSFER_EXPIRY; return value; });
    const write = jest.spyOn(persistence, 'replace');
    await expect(service.chunk(auth(bob), id, 0)).rejects.toThrow('expired');
    expect(write).not.toHaveBeenCalled();
});

test('unrelated ledger mutation during a delayed read does not invalidate file authority', async () => {
    const f = await create(); const id = f.context.transferId;
    await service.put(auth(), id, 'manifest', object(80, 1)); await service.put(auth(), id, 0, object(17, 2)); await service.complete(auth(), id);
    const original = persistence.object.bind(persistence);
    jest.spyOn(persistence, 'object').mockImplementation(async (...args) => { const value = await original(...args); await create(); return value; });
    await expect(service.chunk(auth(bob), id, 0)).resolves.toEqual(object(17, 2));
});

test.each(['sender', 'recipient'])('status returns chunk progress from final read fence with unchanged state (%s)', async role => {
    const participant = role === 'sender' ? alice : bob;
    const f = await create(); const id = f.context.transferId;
    const original = persistence.read.bind(persistence);
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const entered = new Promise<void>(r => { started = r; });
    jest.spyOn(persistence, 'read').mockImplementationOnce(async account => { started(); await gate; return original(account); });
    const reading = service.status(auth(participant), id);
    await entered;
    await service.put(auth(), id, 0, object(17, 2));
    await service.put(auth(), id, 'manifest', object(80, 1));
    release();
    const result = await reading;
    expect(result).toMatchObject({ state: 'incomplete', indices: [0] });
    if (participant === alice) expect(result.manifest).toEqual(object(80, 1));
    else expect(result).not.toHaveProperty('manifest');
});

test.each(['trust', 'session'])('delayed chunk read revalidates %s before returning ciphertext', async kind => {
    const f = await create(); const id = f.context.transferId;
    await service.put(auth(), id, 'manifest', object(80, 1));
    await service.put(auth(), id, 0, object(17, 2)); await service.complete(auth(), id);
    let revoked = false;
    const request = { ...auth(bob), expiresAt: now + 1000, deviceTrust: { assertTrusted: async () => { if (revoked) throw new Error('revoked'); } } };
    const original = persistence.object.bind(persistence);
    jest.spyOn(persistence, 'object').mockImplementation(async (...args) => {
        const value = await original(...args);
        if (kind === 'trust') revoked = true; else now += 1000;
        return value;
    });
    await expect(service.chunk(request, id, 0)).rejects.toThrow(kind === 'trust' ? 'revoked' : 'authorization');
});

test('transfer expiry during the final asynchronous trust fence cannot release ciphertext', async () => {
    const f = await create(); const id = f.context.transferId;
    await service.put(auth(), id, 'manifest', object(80, 1));
    await service.put(auth(), id, 0, object(17, 2)); await service.complete(auth(), id);
    let checks = 0;
    const request = { ...auth(bob), deviceTrust: { assertTrusted: async () => { if (++checks === 2) now += L.TRANSFER_EXPIRY; } } };
    await expect(service.chunk(request, id, 0)).rejects.toThrow('expired');
});

test.each([2, 3])('write expiry at trust fence %i cannot report an available upload', async fence => {
    const f = await create(); let checks = 0;
    const request = { ...auth(), deviceTrust: { assertTrusted: async () => { if (++checks === fence) now += L.TRANSFER_EXPIRY; } } };
    await expect(service.put(request, f.context.transferId, 0, object(17, 2))).rejects.toThrow('expired');
});
// K3-212: a full stored-bytes quota says when enough of the sender's own files expire, so the app can say "frees at <time>".
test('a stored-bytes quota refusal carries retryAt, the expiry that frees enough space; other refusals carry none', async () => {
    const MiB = 1024 * 1024;
    const stored = (size: number, createdAt: number) => ({ version: 2 as const, context: { ...binding, transferId: randomUUID(), fileSize: size, chunkSize: L.MAX_CHUNK_SIZE, chunkCount: Math.ceil(size / L.MAX_CHUNK_SIZE) },
        createdAt, expiresAt: createdAt + L.TRANSFER_EXPIRY, state: 'available' as const, indices: [], reserved: reservationBytes(size, Math.ceil(size / L.MAX_CHUNK_SIZE)), chunks: {} });
    // Reservations are about 4/3 of the file size: three 2 MiB files hold ~8.1 of the 12 MiB.
    const oldest = stored(2 * MiB, now - 3 * 3_600_000), middle = stored(2 * MiB, now - 2 * 3_600_000), newest = stored(2 * MiB, now - 3_600_000);
    persistence.records.set('account-alice', { _id: 'account-alice', revision: 1, transfers: [newest, oldest, middle] });
    // 4 MiB fits after the oldest file expires; 6 MiB needs the oldest and the middle one.
    await expect(create(4 * MiB)).rejects.toMatchObject({ category: 'quota', retryAt: oldest.expiresAt });
    await expect(create(6 * MiB)).rejects.toMatchObject({ category: 'quota', retryAt: middle.expiresAt });
    // Two uploads already in progress: not a time-based limit, so no retryAt.
    persistence.records.set('account-alice', { _id: 'account-alice', revision: 2, transfers: [] });
    await create(); await create();
    const refusal = await create().catch((error: unknown) => error);
    expect(refusal).toMatchObject({ category: 'quota' });
    expect((refusal as { retryAt?: number }).retryAt).toBeUndefined();
});
// K3-209 option A: the authenticated recipient releases a fully uploaded file after its download. The ciphertext stays
// readable for a 10-minute grace window (a failed save can still fetch again), then the next commit purges it.
const GRACE = 10 * 60 * 1000;
const availableFile = async (size = 1) => {
    const f = await create(size); const id = f.context.transferId;
    await service.put(auth(), id, 'manifest', object(80, 1)); await service.put(auth(), id, 0, object(17, 2)); await service.complete(auth(), id);
    return id;
};
test('K3-209: a release keeps the file readable and answers exactly as today during the grace window', async () => {
    const id = await availableFile(); const before = await service.status(auth(bob), id);
    await expect(service.cancel(auth(bob), id)).resolves.toEqual(before);
    await expect(service.status(auth(bob), id)).resolves.toEqual(before);
    await expect(service.status(auth(), id)).resolves.toMatchObject({ state: 'available', indices: [0] });
    now += GRACE - 1;
    await expect(service.chunk(auth(bob), id, 0)).resolves.toEqual(object(17, 2));
    expect(persistence.records.get('account-alice')!.transfers[0].reserved).toBeGreaterThan(0);
});
test('K3-209: after the grace window reads fail as expired and the next commit frees reservation and stored bytes', async () => {
    const id = await availableFile(); await service.cancel(auth(bob), id);
    now += GRACE;
    await expect(service.chunk(auth(bob), id, 0)).rejects.toThrow('expired');
    await expect(service.status(auth(bob), id)).resolves.toMatchObject({ state: 'expired', indices: [] });
    expect(persistence.records.get('account-alice')!.transfers[0].reserved).toBeGreaterThan(0);
    await service.cleanup();
    expect(persistence.records.get('account-alice')!.transfers[0]).toMatchObject({ state: 'expired', reserved: 0, chunks: {} });
    expect(persistence.records.get('account-alice')!.transfers[0]).not.toHaveProperty('manifest');
    expect([...persistence.objects.keys()].some(k => k.includes(id))).toBe(false);
    await expect(service.cancel(auth(bob), id)).resolves.toMatchObject({ state: 'expired' });
});
test('K3-209: a repeated release does not extend the grace window', async () => {
    const id = await availableFile(); await service.cancel(auth(bob), id);
    now += GRACE - 1000; await service.cancel(auth(bob), id);
    now += 1000;
    await expect(service.chunk(auth(bob), id, 0)).rejects.toThrow('expired');
});
test('K3-209: quota frees at the purge, not at the release; a quota refusal says when the grace ends', async () => {
    const MiB = 1024 * 1024; const createdAt = now - 3_600_000; const transferId = randomUUID();
    persistence.records.set('account-alice', { _id: 'account-alice', revision: 1, transfers: [{ version: 2, context: { ...binding, transferId, fileSize: 8 * MiB, chunkSize: L.MAX_CHUNK_SIZE, chunkCount: 32 }, createdAt, expiresAt: createdAt + L.TRANSFER_EXPIRY, state: 'available', indices: [], reserved: reservationBytes(8 * MiB, 32), chunks: {} }] });
    await expect(create(2 * MiB)).rejects.toThrow('quota');
    await service.cancel(auth(bob), transferId);
    await expect(create(2 * MiB)).rejects.toMatchObject({ category: 'quota', retryAt: now + GRACE });
    now += GRACE;
    await expect(create(2 * MiB)).resolves.toMatchObject({ state: 'incomplete' });
});
test('K3-209: only the bound recipient may release, and only a fully uploaded file; third parties stay denied', async () => {
    const incomplete = (await create()).context.transferId;
    await expect(service.cancel(auth(bob), incomplete)).rejects.toThrow('authorization');
    const id = await availableFile();
    await expect(service.cancel(auth(mallory), id)).rejects.toThrow('authorization');
    await expect(service.cancel({ ...auth(bob), identityReference: fingerprint('M') }, id)).rejects.toThrow('authorization');
    await expect(service.cancel({ ...auth(bob), conversationId: randomUUID() }, id)).rejects.toThrow('authorization');
    await expect(service.cancel({ ...auth(bob), permissions: ['attachment:read'] }, id)).rejects.toThrow('authorization');
    await expect(service.cancel({ ...auth(bob), deviceTrust: { assertTrusted: async () => { throw new Error('revoked'); } } }, id)).rejects.toThrow('revoked');
    now += GRACE;
    await expect(service.chunk(auth(bob), id, 0)).resolves.toEqual(object(17, 2));
});
test('K3-209: sender cancel stays immediate, also during the grace window; release after cancel or expiry changes nothing', async () => {
    const canceled = await availableFile(); await service.cancel(auth(), canceled);
    await expect(service.cancel(auth(bob), canceled)).resolves.toMatchObject({ state: 'canceled' });
    const released = await availableFile(); await service.cancel(auth(bob), released);
    await expect(service.cancel(auth(), released)).resolves.toMatchObject({ state: 'canceled', indices: [] });
    await expect(service.chunk(auth(bob), released, 0)).rejects.toThrow('canceled');
});
test('K3-209: a recipient that never releases (old client) keeps the file until the 24 h expiry', async () => {
    const id = await availableFile();
    await expect(service.chunk(auth(bob), id, 0)).resolves.toEqual(object(17, 2));
    now += L.TRANSFER_EXPIRY - 1; await service.cleanup();
    expect(persistence.records.get('account-alice')!.transfers[0]).toMatchObject({ state: 'available' });
    expect(persistence.records.get('account-alice')!.transfers[0].reserved).toBeGreaterThan(0);
    now += 1; await service.cleanup();
    expect(persistence.records.get('account-alice')!.transfers[0]).toMatchObject({ state: 'expired', reserved: 0 });
});
