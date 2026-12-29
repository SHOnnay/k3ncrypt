import { randomUUID } from 'crypto';
import { MongoNetworkError, MongoNetworkTimeoutError, MongoServerError, MongoServerSelectionError } from 'mongodb';
import { FileError, FileLedgerService, RELEASE_GRACE, type FileLedger, type FileLedgerPersistence, type FileObjectWrite, type StoredFile } from './fileLedger';
import { GlobalFileCap } from './filesCap';
import { SPLIT_LIMITS, splitReservationBytes } from './filesLimits';
import { BACK_OFF, ORPHAN_AGE, SplitFileLedgerPersistence, chunkKey, type ChunkStore, type ChunkWrite, type LedgerRecords, type LedgerUsage } from './filesStore';
import { FILE_LIMITS as L, reservationBytes, type FileBinding, type WireObject } from '../../service/src/files/protocol';
import type { AuthenticatedContext } from '../security/authorizationContext';
import { DAY_MS } from '../db/retention';

// The driver does not export these two, so take its own classes.
const { PoolClearedError, WaitQueueTimeoutError } = require('mongodb/lib/cmap/errors');
const poolWait = () => new WaitQueueTimeoutError('busy', 'host');
const lost = () => new MongoNetworkError('connection lost');
const wire = (n: number, size = 17): WireObject => ({ nonce: Buffer.alloc(12, n).toString('base64url'), ciphertext: Buffer.alloc(size, n).toString('base64url') });
let now: number; let order: string[];

class MemoryChunks implements ChunkStore {
  rows = new Map<string, ChunkWrite & { storedAt: number }>();
  failDelete = false;
  async put(chunk: ChunkWrite): Promise<void> {
    order.push('chunk'); const key = chunkKey(chunk.transferId, chunk.index); const row = this.rows.get(key);
    if (row && (row.object.nonce !== chunk.object.nonce || row.object.ciphertext !== chunk.object.ciphertext)) throw new FileError('conflict');
    this.rows.set(key, { ...structuredClone(chunk), storedAt: now });
  }
  async get(transferId: string, index: number): Promise<WireObject | undefined> { return this.rows.get(chunkKey(transferId, index))?.object; }
  async deleteTransfer(account: string, transferId: string): Promise<void> { order.push('delete'); if (this.failDelete) throw new Error('down'); for (const [key, row] of this.rows) if (row.account === account && row.transferId === transferId) this.rows.delete(key); }
  async keys(): Promise<string[]> { return [...this.rows.keys()]; }
  async deleteKeys(keys: readonly string[], storedBefore: Date): Promise<number> { let n = 0; for (const key of keys) if (this.rows.get(key)!.storedAt < storedBefore.getTime()) { this.rows.delete(key); n++; } return n; }
}
class MemoryRecords implements LedgerRecords {
  rows = new Map<string, FileLedger>(); refuse = 0;
  async read(account: string): Promise<FileLedger | undefined> { const row = this.rows.get(account); return row && structuredClone(row); }
  async locate(id: string): Promise<FileLedger | undefined> { const row = [...this.rows.values()].find(v => v.transfers.some(f => f.context.transferId === id)); return row && structuredClone(row); }
  async replace(before: FileLedger | undefined, after: FileLedger): Promise<boolean> { order.push('ledger'); if (this.refuse-- > 0 || this.rows.get(after._id)?.revision !== before?.revision) return false; this.rows.set(after._id, structuredClone(after)); return true; }
  async *accounts(): AsyncIterable<string> { yield* this.rows.keys(); }
  async listedChunks(): Promise<Set<string>> { return new Set([...this.rows.values()].flatMap(v => v.transfers.flatMap(f => Object.keys(f.chunks).map(i => chunkKey(f.context.transferId, Number(i)))))); }
  async usage(): Promise<LedgerUsage> { return { reserved: 0, young: 0, frees: [] }; }
  async dataSize(): Promise<number> { return 0; }
}
const file = (transferId: string, extra: Partial<StoredFile> = {}): StoredFile => ({ version: 2, context: { transferId } as StoredFile['context'], createdAt: now, expiresAt: now + 3 * DAY_MS, state: 'incomplete', indices: [], reserved: 100, chunks: {}, ...extra });
const ledger = (revision: number, ...transfers: StoredFile[]): FileLedger => ({ _id: 'account-a', revision, transfers });

describe('split file store: one document per chunk beside the ledger', () => {
  let chunks: MemoryChunks, records: MemoryRecords, unavailable: jest.Mock, store: SplitFileLedgerPersistence; const id = randomUUID();
  beforeEach(() => { now = Date.UTC(2026, 11, 1); order = []; chunks = new MemoryChunks(); records = new MemoryRecords(); unavailable = jest.fn(); store = new SplitFileLedgerPersistence(records, chunks, unavailable, () => now); });
  const listed = { 0: { nonce: wire(1).nonce, bytes: 17 } };
  const seed = async () => { await store.replace(undefined, ledger(1, file(id))); order = []; };

  test('a chunk is stored before the ledger lists it, and is purged 24 h after the transfer expires', async () => {
    await seed();
    await expect(store.replace(ledger(1, file(id)), ledger(2, file(id, { chunks: listed })), { transferId: id, index: 0, value: wire(1) })).resolves.toBe(true);
    expect(order).toEqual(['chunk', 'ledger']);
    expect(chunks.rows.get(chunkKey(id, 0))).toMatchObject({ account: 'account-a', transferId: id, index: 0, purgeAt: new Date(now + 4 * DAY_MS) });
    await expect(store.object('account-a', id, 0)).resolves.toEqual(wire(1));
  });
  test('a retry with the same bytes continues after a lost ledger write; other bytes are a conflict', async () => {
    await seed(); records.refuse = 1; const object = { transferId: id, index: 0, value: wire(1) };
    await expect(store.replace(ledger(1, file(id)), ledger(2, file(id, { chunks: listed })), object)).resolves.toBe(false);
    await expect(store.replace(ledger(1, file(id)), ledger(2, file(id, { chunks: listed })), { ...object, value: wire(2) })).rejects.toMatchObject({ category: 'conflict' });
    expect(records.rows.get('account-a')!.revision).toBe(1);
    await expect(store.replace(ledger(1, file(id)), ledger(2, file(id, { chunks: listed })), object)).resolves.toBe(true);
    expect(unavailable).not.toHaveBeenCalled();
  });
  test('chunks are deleted only after the ledger commit that frees the transfer; a failed delete does not fail the commit', async () => {
    await seed(); await store.replace(ledger(1, file(id)), ledger(2, file(id, { chunks: listed })), { transferId: id, index: 0, value: wire(1) });
    const before = ledger(2, file(id, { chunks: listed })), after = ledger(3, file(id, { state: 'canceled', reserved: 0 }));
    records.refuse = 1; await store.replace(before, after); expect(chunks.rows.size).toBe(1);
    order = []; chunks.failDelete = true;
    await expect(store.replace(before, after)).resolves.toBe(true); expect(order).toEqual(['ledger', 'delete']); expect(chunks.rows.size).toBe(1);
    chunks.failDelete = false; now += ORPHAN_AGE + 1;
    await expect(store.deleteOrphanChunks()).resolves.toBe(1); expect(chunks.rows.size).toBe(0);
  });
  test('a transfer dropped from the ledger loses its chunks', async () => {
    await seed(); await store.replace(ledger(1, file(id)), ledger(2, file(id, { chunks: listed })), { transferId: id, index: 0, value: wire(1) });
    await store.replace(ledger(2, file(id, { chunks: listed })), ledger(3)); expect(chunks.rows.size).toBe(0);
  });
  test('orphans: an unlisted chunk goes after 10 minutes, a listed one stays, a retried one is young again', async () => {
    await seed(); await store.replace(ledger(1, file(id)), ledger(2, file(id, { chunks: listed })), { transferId: id, index: 0, value: wire(1) });
    const orphan = (transferId: string, index: number) => ({ account: 'account-a', transferId, index, object: wire(9), purgeAt: new Date(now) });
    const gone = randomUUID(); await chunks.put(orphan(gone, 0)); await chunks.put(orphan(id, 1));
    now += ORPHAN_AGE; await expect(store.deleteOrphanChunks()).resolves.toBe(0);
    await chunks.put(orphan(id, 1)); now += 1;
    await expect(store.deleteOrphanChunks()).resolves.toBe(1);
    expect([...chunks.rows.keys()]).toEqual([chunkKey(id, 0), chunkKey(id, 1)]);
  });
  test('a database failure is reported once as storage and counted; it never carries the driver error', async () => {
    jest.spyOn(records, 'locate').mockRejectedValue(new Error('server selection timed out: host'));
    const failure = await store.locate(id).catch((e: unknown) => e);
    expect(failure).toMatchObject({ category: 'storage', message: 'File transfer: storage.' }); expect(unavailable).toHaveBeenCalledTimes(1);
  });
});

class MemoryMain implements FileLedgerPersistence {
  rows = new Map<string, FileLedger>(); objects = new Map<string, WireObject>();
  async read(account: string): Promise<FileLedger | undefined> { const row = this.rows.get(account); return row && structuredClone(row); }
  async locate(id: string): Promise<FileLedger | undefined> { const row = [...this.rows.values()].find(v => v.transfers.some(f => f.context.transferId === id)); return row && structuredClone(row); }
  async replace(before: FileLedger | undefined, after: FileLedger, object?: FileObjectWrite): Promise<boolean> { if (this.rows.get(after._id)?.revision !== before?.revision) return false; this.rows.set(after._id, structuredClone(after)); if (object) this.objects.set(chunkKey(object.transferId, object.index), object.value); return true; }
  async object(_account: string, transferId: string, index: number): Promise<WireObject | undefined> { return this.objects.get(chunkKey(transferId, index)); }
  async *accounts(): AsyncIterable<string> { yield* this.rows.keys(); }
}

describe('file service with two stores', () => {
  const MiB = 1024 * 1024, HOUR = 3_600_000, MINUTE = 60_000;
  const alice = randomUUID(), bob = randomUUID(), mallory = randomUUID(), conversationId = randomUUID();
  const fp = (c: string): string => 'K3 ' + Array(10).fill(c.repeat(4)).join(' ') + ' ' + c.repeat(3);
  const identities = new Map<string, string>([[alice, fp('A')], [bob, fp('B')], [mallory, fp('M')]]);
  const binding: FileBinding = { conversationId, senderParticipantId: alice, recipientParticipantId: bob, senderIdentityReference: fp('A'), recipientIdentityReference: fp('B') };
  const auth = (id = alice): AuthenticatedContext => ({ sessionId: id, requestId: randomUUID(), participantId: id, conversationId, identityReference: identities.get(id), accountIdentityReference: id === alice ? 'account-a' : 'account-b', createdAt: 1, expiresAt: Number.MAX_SAFE_INTEGER, permissions: ['attachment:create', 'attachment:read', 'attachment:write', 'attachment:delete'], deviceTrust: { assertTrusted: async () => {} } });
  let main: MemoryMain, chunks: MemoryChunks, records: MemoryRecords, accountCreatedAt: jest.Mock, orphansDeleted: jest.Mock;
  const make = (creates = true, retentionChoice = true): FileLedgerService => {
    const persistence = new SplitFileLedgerPersistence(records, chunks, undefined, () => now);
    return new FileLedgerService(main, async (c, p) => c === conversationId ? identities.get(p) : undefined, () => now, { persistence, creates, retentionChoice, accountCreatedAt, orphansDeleted, cap: new GlobalFileCap(persistence, () => undefined, () => now) });
  };
  beforeEach(() => { now = Date.UTC(2026, 11, 20); order = []; main = new MemoryMain(); chunks = new MemoryChunks(); records = new MemoryRecords(); accountCreatedAt = jest.fn(async () => now - 30 * DAY_MS); orphansDeleted = jest.fn(); });
  const create = (service: FileLedgerService, fileSize = 1, extra: object = {}) => service.create(auth(), { version: 2, binding, fileSize, ...extra });
  const upload = async (service: FileLedgerService, extra: object = {}) => {
    const id = (await create(service, 1, extra)).context.transferId;
    await service.put(auth(), id, 'manifest', wire(1, 80)); await service.put(auth(), id, 0, wire(2)); await service.complete(auth(), id); return id;
  };
  const held = (size: number, expiresAt: number, reserved = splitReservationBytes(size, Math.ceil(size / L.MAX_CHUNK_SIZE))) => file(randomUUID(), { state: 'available', reserved, expiresAt });
  const v3 = () => records.rows.get('account-a')!, v2 = () => main.rows.get('account-a')!;

  test('store = main: creates stay in the main store under the old limits', async () => {
    const service = make(false); await create(service);
    expect(v2().transfers).toHaveLength(1); expect(records.rows.size).toBe(0);
    await expect(create(service, L.MAX_FILE_SIZE + 1)).rejects.toThrow('limits');
  });
  test('store = split: a whole transfer lives on the files cluster, authorization unchanged', async () => {
    const service = make(); const id = await upload(service);
    expect(main.rows.size).toBe(0); expect(chunks.rows.size).toBe(1);
    const asked = jest.spyOn(main, 'locate'); await service.status(auth(bob), id); expect(asked).not.toHaveBeenCalled();
    await expect(service.chunk(auth(bob), id, 0)).resolves.toEqual(wire(2));
    await expect(service.put(auth(), id, 0, wire(2))).resolves.toMatchObject({ state: 'available' });
    await expect(service.put(auth(), id, 0, wire(3))).rejects.toThrow('conflict');
    for (const run of [() => service.status(auth(mallory), id), () => service.chunk(auth(mallory), id, 0), () => service.chunk(auth(), id, 0), () => service.cancel(auth(mallory), id), () => service.put(auth(bob), id, 0, wire(2)), () => service.status({ ...auth(bob), conversationId: randomUUID() }, id)]) await expect(run()).rejects.toThrow('authorization');
    await service.cancel(auth(), id); expect(chunks.rows.size).toBe(0); expect(v3().transfers[0]).toMatchObject({ state: 'canceled', reserved: 0 });
  });
  test.each([true, false])('dual read: transfers of both stores stay usable to the end, whatever the switch says (split = %s)', async after => {
    const old = (await create(make(false))).context.transferId; const recent = (await create(make(true))).context.transferId;
    const service = make(after);
    for (const id of [old, recent]) {
      await service.put(auth(), id, 'manifest', wire(1, 80)); await service.put(auth(), id, 0, wire(2)); await service.complete(auth(), id);
      await expect(service.chunk(auth(bob), id, 0)).resolves.toEqual(wire(2)); await service.cancel(auth(bob), id);
    }
    expect([...main.objects.keys()]).toEqual([chunkKey(old, 0)]); expect([...chunks.rows.keys()]).toEqual([chunkKey(recent, 0)]);
    now += RELEASE_GRACE; await service.cleanup();
    expect(v2().transfers[0]).toMatchObject({ state: 'expired', reserved: 0 }); expect(v3().transfers[0]).toMatchObject({ state: 'expired', reserved: 0 }); expect(chunks.rows.size).toBe(0);
  });
  test('a chunk whose nonce is not the one the ledger lists, or that is missing, is never served', async () => {
    const service = make(); const id = await upload(service); const row = chunks.rows.get(chunkKey(id, 0))!;
    row.object = wire(7); await expect(service.chunk(auth(bob), id, 0)).rejects.toMatchObject({ category: 'storage' });
    chunks.rows.clear(); await expect(service.chunk(auth(bob), id, 0)).rejects.toMatchObject({ category: 'storage' });
  });
  test('cleanup sweeps and counts orphans, and runs on the files cluster even when the main pass fails', async () => {
    const service = make(); await chunks.put({ account: 'account-a', transferId: randomUUID(), index: 0, object: wire(1), purgeAt: new Date(now) });
    now += ORPHAN_AGE + 1; jest.spyOn(main, 'accounts').mockImplementation(() => { throw new Error('main down'); });
    await expect(service.cleanup()).rejects.toThrow('main down'); expect(chunks.rows.size).toBe(0); expect(orphansDeleted).toHaveBeenCalledWith(1);
  });

  test('new limits: 25 MiB and 100 chunks per file, 2 uploads, 50 MiB in flight, 32 records; the reservation counts real bytes', async () => {
    const service = make(); const f = await create(service, 25 * MiB);
    expect(f.context.chunkCount).toBe(100); expect(v3().transfers[0].reserved).toBe(25 * MiB + 100 * 16 + 100 * 256 + 16384);
    await expect(create(service, 25 * MiB + 1)).rejects.toThrow('limits');
    await create(service, 25 * MiB); await expect(create(service)).rejects.toThrow('quota');
    records.rows.set('account-a', ledger(1, ...Array.from({ length: 32 }, (_, n) => held(1, now + (n + 1) * HOUR))));
    await expect(create(service)).rejects.toMatchObject({ category: 'quota', retryAt: now + HOUR });
  });
  test('byte quotas are file sizes plus the overhead of the full files that fit in them', () => {
    const overhead = splitReservationBytes(25 * MiB, 100) - 25 * MiB;
    expect(SPLIT_LIMITS).toMatchObject({ MAX_INCOMPLETE_BYTES_PER_USER: 50 * MiB + 2 * overhead, MAX_STORED_BYTES_PER_USER: 60 * MiB + 3 * overhead, NEW_ACCOUNT_STORED_BYTES: 25 * MiB + overhead, GLOBAL_RESERVED_BYTES: 400 * MiB });
  });
  test('in flight: two full 25 MiB uploads fit exactly; one byte over does not', async () => {
    const full = splitReservationBytes(25 * MiB, 100), service = make(); const uploading = (reserved: number) => ledger(1, file(randomUUID(), { reserved }));
    records.rows.set('account-a', uploading(full)); await expect(create(service, 25 * MiB)).resolves.toBeDefined();
    records.rows.set('account-a', uploading(full + 1)); await expect(create(service, 25 * MiB)).rejects.toThrow('quota');
  });
  test('new account: one full 25 MiB file fits exactly; one byte over does not', async () => {
    accountCreatedAt.mockImplementation(async () => now); const service = make();
    await expect(create(service, 25 * MiB)).resolves.toBeDefined(); await expect(create(service, 1)).rejects.toThrow('quota');
    records.rows.set('account-a', ledger(1, held(1, now + HOUR, 1))); await expect(create(service, 25 * MiB)).rejects.toMatchObject({ category: 'quota', retryAt: now + HOUR });
    records.rows.clear(); await expect(create(service, 25 * MiB + 1)).rejects.toThrow('limits');
  });
  test('new account: two files share the overhead of one; one byte over that does not fit', async () => {
    accountCreatedAt.mockImplementation(async () => now); const service = make(); const second = 12 * MiB - 16384; // the second file's own record
    await create(service, 13 * MiB); await expect(create(service, second + 1)).rejects.toThrow('quota'); await expect(create(service, second)).resolves.toBeDefined();
  });
  test('60 MiB live: 25 + 25 + 10 MiB fit; one byte over does not', async () => {
    const service = make(); const most = [held(25 * MiB, now + HOUR), held(25 * MiB, now + 2 * HOUR)];
    records.rows.set('account-a', ledger(1, ...most)); await expect(create(service, 10 * MiB)).resolves.toBeDefined();
    const spare = SPLIT_LIMITS.MAX_STORED_BYTES_PER_USER - most[0].reserved - most[1].reserved - splitReservationBytes(10 * MiB, 40);
    records.rows.set('account-a', ledger(1, ...most, held(1, now + 3 * HOUR, spare))); await expect(create(service, 10 * MiB)).resolves.toBeDefined();
    records.rows.set('account-a', ledger(1, ...most, held(1, now + 3 * HOUR, spare + 1))); await expect(create(service, 10 * MiB)).rejects.toMatchObject({ category: 'quota', retryAt: now + HOUR });
  });
  test('60 MiB live per sender; the refusal says when enough frees', async () => {
    const service = make(); records.rows.set('account-a', ledger(1, held(20 * MiB, now + 3 * HOUR), held(20 * MiB, now + HOUR), held(10 * MiB, now + 2 * HOUR)));
    await expect(create(service, 9 * MiB)).resolves.toBeDefined();
    await expect(create(service, 15 * MiB)).rejects.toMatchObject({ category: 'quota', retryAt: now + HOUR });
  });
  test('drain: live bytes in the main store count against the 60 MiB, expired ones do not', async () => {
    const service = make(); const old = held(8 * MiB, now + HOUR, reservationBytes(8 * MiB, 32));
    main.rows.set('account-a', ledger(1, old)); records.rows.set('account-a', ledger(1, held(25 * MiB, now + 5 * HOUR), held(20 * MiB, now + 5 * HOUR)));
    await expect(create(service, 6 * MiB)).rejects.toMatchObject({ category: 'quota', retryAt: now + HOUR });
    expect(v2().revision).toBe(1);
    now += HOUR; await expect(create(service, 6 * MiB)).resolves.toBeDefined();
  });
  test('new account: 25 MiB live during its first 7 days, then 60 MiB; an account without a start time counts as new', async () => {
    const service = make(); const start = now; accountCreatedAt.mockResolvedValue(start);
    records.rows.set('account-a', ledger(1, held(20 * MiB, now + 7 * DAY_MS)));
    await expect(create(service, 4 * MiB)).resolves.toBeDefined();
    await expect(create(service, 5 * MiB)).rejects.toMatchObject({ category: 'quota' }); expect(accountCreatedAt).toHaveBeenCalledWith('account-a');
    now = start + 7 * DAY_MS - 1; await expect(create(service, 6 * MiB)).rejects.toThrow('quota');
    accountCreatedAt.mockResolvedValue(undefined); await expect(create(service, 6 * MiB)).rejects.toThrow('quota');
    accountCreatedAt.mockResolvedValue(start); now = start + 7 * DAY_MS;
    records.rows.set('account-a', ledger(1, held(20 * MiB, now + DAY_MS))); await expect(create(service, 6 * MiB)).resolves.toBeDefined();
  });
  test('the drain counts for a new account too, and the main store itself has no new-account rule', async () => {
    accountCreatedAt.mockResolvedValue(now); main.rows.set('account-a', ledger(1, held(8 * MiB, now + HOUR, reservationBytes(8 * MiB, 32))));
    await expect(create(make(), 15 * MiB)).rejects.toMatchObject({ category: 'quota', retryAt: now + HOUR });
    accountCreatedAt.mockClear(); await create(make(false), MiB / 2); expect(accountCreatedAt).not.toHaveBeenCalled();
  });
  test.each([['7 days', 7 * DAY_MS, true], ['just under 30 days', 30 * DAY_MS - 1, true], ['30 days', 30 * DAY_MS, false], ['unknown', undefined, true]] as const)('an account aged %s shares the young pool: %s ms, %s', async (_name, age, shares) => {
    accountCreatedAt.mockResolvedValue(age === undefined ? undefined : now - age); const service = make();
    jest.spyOn(records, 'usage').mockResolvedValue({ reserved: SPLIT_LIMITS.GLOBAL_YOUNG_BYTES, young: SPLIT_LIMITS.GLOBAL_YOUNG_BYTES, frees: [{ at: now + HOUR, bytes: 30 * MiB, young: 30 * MiB }] });
    if (shares) await expect(create(service, MiB)).rejects.toMatchObject({ category: 'quota', retryAt: now + HOUR });
    else { await create(service, MiB); expect(v3().transfers[0]).not.toHaveProperty('young'); }
  });
  test('between 7 and 30 days an account has the 60 MiB quota and its files count for the young pool', async () => {
    accountCreatedAt.mockResolvedValue(now - 7 * DAY_MS); const service = make(); await create(service, 25 * MiB); await create(service, 25 * MiB);
    expect(v3().transfers.map(f => f.young)).toEqual([true, true]);
  });
  test('global cap: 400 MiB over all senders refuses the next create with a time; the main store is not capped', async () => {
    jest.spyOn(records, 'usage').mockResolvedValue({ reserved: 399 * MiB, young: 0, frees: [{ at: now + HOUR, bytes: 30 * MiB, young: 0 }] });
    await expect(create(make(), 2 * MiB)).rejects.toMatchObject({ category: 'quota', retryAt: now + HOUR }); expect(records.rows.size).toBe(0);
    await expect(create(make(false), 2 * MiB)).resolves.toBeDefined();
    const service = make(); await create(service, MiB / 2); await expect(create(service, MiB)).rejects.toThrow('quota');
  });

  test.each([[undefined, 1], [1, 1], [3, 3], [7, 7]])('retentionDays %s keeps the file %i day(s), plus 24 h as "expired"', async (retentionDays, days) => {
    const service = make(); const id = await upload(service, retentionDays === undefined ? {} : { retentionDays }); const status = await service.status(auth(bob), id);
    expect(status.expiresAt - status.createdAt).toBe(days * DAY_MS); expect(status).not.toHaveProperty('retentionDays');
    expect(v3().transfers[0].retentionDays).toBe(days); expect(chunks.rows.get(chunkKey(id, 0))!.purgeAt.getTime()).toBe(status.expiresAt + DAY_MS);
    now = status.expiresAt - 1; await expect(service.chunk(auth(bob), id, 0)).resolves.toEqual(wire(2));
    now += 1; await expect(service.chunk(auth(bob), id, 0)).rejects.toThrow('expired');
    await service.cleanup(); expect(chunks.rows.size).toBe(0); expect(v3().transfers).toHaveLength(1);
    now += DAY_MS; await service.cleanup(); expect(v3().transfers).toHaveLength(0);
  });
  test.each([0, 2, 8, -1, 1.5, '3', null, [3]])('retentionDays %p is refused', async retentionDays => { await expect(create(make(), 1, { retentionDays })).rejects.toThrow('limits'); });
  test('3 and 7 days need the choice flag and the files cluster; 1 day is always accepted', async () => {
    for (const service of [make(true, false), make(false, true), make(false, false)]) {
      for (const retentionDays of [3, 7]) await expect(create(service, 1, { retentionDays })).rejects.toThrow('limits');
      await expect(create(service, 1, { retentionDays: 1 })).resolves.toBeDefined(); main.rows.clear(); records.rows.clear();
    }
    await expect(create(make(), 1, { retentionDays: 3, extra: 1 })).rejects.toThrow('limits');
  });
  test('recipient release ends a 7-day file after the same 10-minute grace', async () => {
    const service = make(); const id = await upload(service, { retentionDays: 7 }); await service.cancel(auth(bob), id);
    now += RELEASE_GRACE - 1; await expect(service.chunk(auth(bob), id, 0)).resolves.toEqual(wire(2));
    now += 1; await expect(service.chunk(auth(bob), id, 0)).rejects.toThrow('expired');
  });
  test('files cluster down: file calls answer storage', async () => {
    const service = make(); jest.spyOn(records, 'locate').mockRejectedValue(new Error('down')); jest.spyOn(records, 'read').mockRejectedValue(new Error('down'));
    await expect(create(service)).rejects.toMatchObject({ category: 'storage' }); await expect(service.status(auth(), randomUUID())).rejects.toMatchObject({ category: 'storage' });
  });

  describe('abandoned uploads', () => {
    test.each([1, 3, 7])('kept %i day(s): 2 h without a new chunk frees the reservation, the slot and the bytes', async retentionDays => {
      const service = make(); const id = (await create(service, 2 * L.MAX_CHUNK_SIZE, { retentionDays })).context.transferId; await create(service, 1, { retentionDays });
      await expect(create(service, 3)).rejects.toMatchObject({ category: 'quota', retryAt: now + 15 * MINUTE });
      now += 15 * MINUTE - 1; await service.put(auth(), id, 0, wire(2, L.MAX_CHUNK_SIZE + 16)); await service.put(auth(), id, 'manifest', wire(1, 80));
      now += 2 * HOUR - 1; await service.put(auth(), id, 0, wire(2, L.MAX_CHUNK_SIZE + 16)); // a repeat is no progress
      now += 1; await expect(service.put(auth(), id, 1, wire(3, L.MAX_CHUNK_SIZE + 16))).rejects.toThrow('expired'); await expect(service.status(auth(), id)).resolves.toMatchObject({ state: 'expired' });
      await service.cleanup(); expect(chunks.rows.size).toBe(0); expect(v3().transfers.map(f => f.reserved)).toEqual([0, 0]);
      await expect(create(service, 25 * MiB)).resolves.toBeDefined();
    });
    test('no first chunk within 15 minutes ends the upload; a manifest alone does not extend it', async () => {
      const service = make(); const id = (await create(service, 25 * MiB, { retentionDays: 7 })).context.transferId; now += 10 * MINUTE; await service.put(auth(), id, 'manifest', wire(1, 80));
      now += 5 * MINUTE - 1; await service.cleanup(); expect(v3().transfers[0].reserved).toBeGreaterThan(0);
      now += 1; await expect(service.put(auth(), id, 0, wire(2, L.MAX_CHUNK_SIZE + 16))).rejects.toThrow('expired'); await service.cleanup(); expect(v3().transfers[0]).toMatchObject({ state: 'expired', reserved: 0 });
    });
    test('a slow honest upload works: first chunk after 14 minutes, then one chunk every 119', async () => {
      const service = make(); const id = (await create(service, 3 * L.MAX_CHUNK_SIZE)).context.transferId; await service.put(auth(), id, 'manifest', wire(1, 80)); now += 14 * MINUTE;
      for (const index of [0, 1, 2]) { await service.put(auth(), id, index, wire(index + 2, L.MAX_CHUNK_SIZE + 16)); now += 119 * MINUTE; await service.cleanup(); }
      await expect(service.complete(auth(), id)).resolves.toMatchObject({ state: 'available' });
    });
    test('a chunk that began before the first one was stored is judged by the newest deadline', async () => {
      const service = make(); const id = (await create(service, 2 * L.MAX_CHUNK_SIZE)).context.transferId; now += 14 * MINUTE; const locate = records.locate.bind(records);
      let go!: () => void; const gate = new Promise<void>(resolve => { go = resolve; }); jest.spyOn(records, 'locate').mockImplementationOnce(async key => { const old = await locate(key); await gate; return old; });
      const second = service.put(auth(), id, 1, wire(3, L.MAX_CHUNK_SIZE + 16)); await service.put(auth(), id, 0, wire(2, L.MAX_CHUNK_SIZE + 16)); now += 2 * MINUTE; go();
      await expect(second).resolves.toMatchObject({ indices: [0, 1] });
    });
    test('the deadline passing between the check and the commit refuses the chunk', async () => {
      const service = make(); const id = (await create(service)).context.transferId; now += 15 * MINUTE - 1; let checks = 0;
      await expect(service.put({ ...auth(), deviceTrust: { assertTrusted: async () => { if (++checks === 2) now += 1; } } }, id, 0, wire(2))).rejects.toThrow('expired'); expect(chunks.rows.size).toBe(0);
    });
    test('a create retried after a lost answer takes the place of the untouched first one when both do not fit', async () => {
      accountCreatedAt.mockImplementation(async () => now); const service = make(); const first = (await create(service, 25 * MiB)).context.transferId; const again = (await create(service, 25 * MiB)).context.transferId;
      expect(v3().transfers.map(f => [f.context.transferId, f.state])).toEqual([[first, 'canceled'], [again, 'incomplete']]); await service.put(auth(), again, 'manifest', wire(1, 80));
      await expect(create(service, 25 * MiB)).rejects.toMatchObject({ category: 'quota', retryAt: now + 15 * MINUTE }); // an upload under way is never replaced
      expect(v3().transfers[1].state).toBe('incomplete');
    });
    test('only the same file size, recipient and retention is replaced, and only when the create would not fit', async () => {
      const service = make(); await create(service, 5); await create(service, 6, { retentionDays: 3 }); await expect(create(service, 7)).rejects.toThrow('quota'); await expect(create(service, 6)).rejects.toThrow('quota');
      expect(v3().transfers.map(f => f.state)).toEqual(['incomplete', 'incomplete']); records.rows.clear();
      await create(service, 5); await create(service, 5); expect(v3().transfers.map(f => f.state)).toEqual(['incomplete', 'incomplete']); await create(service, 5); expect(v3().transfers.map(f => f.state)).toEqual(['canceled', 'incomplete', 'incomplete']);
    });
    test('a finished upload has no idle deadline, and the main store has none at all', async () => {
      const service = make(); const id = await upload(service, { retentionDays: 7 }); expect(v3().transfers[0]).not.toHaveProperty('activeAt'); now += 6 * DAY_MS; await service.cleanup(); await expect(service.chunk(auth(bob), id, 0)).resolves.toEqual(wire(2));
      const old = (await create(make(false))).context.transferId; now += 23 * HOUR; await service.cleanup(); await expect(service.status(auth(), old)).resolves.toMatchObject({ state: 'incomplete' }); expect(v2().transfers[0]).not.toHaveProperty('activeAt');
    });
    test('a chunk accepted just before the deadline is answered as accepted, also when the answer comes after it', async () => {
      const service = make(); const id = (await create(service)).context.transferId; now += 15 * MINUTE - 1;
      const replace = records.replace.bind(records); jest.spyOn(records, 'replace').mockImplementationOnce(async (a, b) => { const done = await replace(a, b); now += 5; return done; });
      await expect(service.put(auth(), id, 0, wire(2))).resolves.toMatchObject({ state: 'incomplete', indices: [0] });
    });
  });
  test('live files and files in the release grace are never dropped, however many records are finished', async () => {
    const service = make(); const live = await upload(service), released = await upload(service); await service.cancel(auth(bob), released); expect(SPLIT_LIMITS.MAX_FINISHED_RECORDS).toBe(64);
    for (let n = 0; n < 70; n++) await service.cancel(auth(), (await create(service)).context.transferId);
    await create(service); expect(v3().transfers.filter(f => f.state === 'canceled')).toHaveLength(64); for (const id of [live, released]) await expect(service.chunk(auth(bob), id, 0)).resolves.toEqual(wire(2));
  });
  test('32 finished files do not lock the sender out; the recipient still reads "expired"', async () => {
    const service = make(); const ids: string[] = [];
    for (let n = 0; n < 40; n++) { const id = await upload(service, { retentionDays: 7 }); await service.cancel(auth(bob), id); ids.push(id); now += RELEASE_GRACE; }
    await expect(create(service)).resolves.toBeDefined(); for (const id of ids) await expect(service.status(auth(bob), id)).resolves.toMatchObject({ state: 'expired' });
  });
  test('finished records are bounded: never-finished uploads go first, then released files, then the oldest', async () => {
    const done = (extra: Partial<StoredFile>) => file(randomUUID(), { state: 'expired', reserved: 0, ...extra }); const most = SPLIT_LIMITS.MAX_FINISHED_RECORDS;
    const waiting = Array.from({ length: most - 1 }, (_, n) => done({ expiresAt: now - HOUR + n })), abandoned = done({ activeAt: now }), released = done({ releasedAt: now });
    records.rows.set('account-a', ledger(1, ...waiting, released, abandoned)); const service = make(); const kept = () => v3().transfers.filter(f => f.reserved === 0).map(f => f.context.transferId);
    const next = (await create(service)).context.transferId; expect(kept()).toHaveLength(most); expect(kept()).not.toContain(abandoned.context.transferId); expect(kept()).toContain(released.context.transferId);
    records.rows.get('account-a')!.transfers.push(done({ expiresAt: now + HOUR })); await create(service); expect(kept()).toHaveLength(most); expect(kept()).not.toContain(released.context.transferId);
    await service.cancel(auth(), next); records.rows.get('account-a')!.transfers.push(done({ expiresAt: now + HOUR }), done({ expiresAt: now + HOUR })); await create(service);
    expect(kept()).toHaveLength(most); expect(kept()).not.toContain(next); expect(kept()).not.toContain(waiting[0].context.transferId); expect(kept()).toContain(waiting[2].context.transferId);
  });
  test('parallel creates of many senders stay inside the global cap; a failed create gives its bytes back', async () => {
    const service = make(); const as = (n: number) => service.create({ ...auth(), accountIdentityReference: `account-${n}` }, { version: 2, binding, fileSize: 25 * MiB });
    const total = () => [...records.rows.values()].flatMap(v => v.transfers).reduce((sum, f) => sum + f.reserved, 0);
    const refusedFirst = { ...auth(), accountIdentityReference: 'account-x', deviceTrust: { assertTrusted: jest.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error('revoked')) } };
    for (let n = 0; n < 20; n++) await expect(service.create({ ...refusedFirst, deviceTrust: { assertTrusted: jest.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error('revoked')) } }, { version: 2, binding, fileSize: 25 * MiB })).rejects.toThrow('revoked');
    const results = await Promise.allSettled(Array.from({ length: 200 }, (_, n) => as(n))); expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(15); expect(total()).toBeLessThanOrEqual(400 * MiB);
  });
  test.each(['cancel', 'retry'])('one new account repeating create and %s holds one reservation, not the pool', async how => {
    accountCreatedAt.mockImplementation(async () => now); const service = make();
    for (let n = 0; n < 40; n++) { const { context } = await create(service, 25 * MiB); if (how === 'cancel') await service.cancel(auth(), context.transferId); }
    for (let n = 0; n < 7; n++) await expect(service.create({ ...auth(), accountIdentityReference: `fresh-${n}` }, { version: 2, binding, fileSize: 25 * MiB })).resolves.toBeDefined();
  });
  test('new accounts together stop at 200 MiB; an older account still sends', async () => {
    const service = make(); accountCreatedAt.mockImplementation(async (account: string) => account === 'account-a' ? now - 30 * DAY_MS : now);
    const results = await Promise.allSettled(Array.from({ length: 20 }, (_, n) => service.create({ ...auth(), accountIdentityReference: `fresh-${n}` }, { version: 2, binding, fileSize: 25 * MiB })));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(8); await expect(create(service, 25 * MiB)).resolves.toBeDefined();
    expect(records.rows.get('fresh-0')!.transfers[0].young).toBe(true); expect(v3().transfers[0]).not.toHaveProperty('young');
  });
  test('above the data size stop a new chunk is refused, a repeat of a stored one is not', async () => {
    const service = make(); const id = (await create(service, 2 * L.MAX_CHUNK_SIZE)).context.transferId; const chunk = (n: number) => wire(n, L.MAX_CHUNK_SIZE + 16); await service.put(auth(), id, 0, chunk(2));
    jest.spyOn(records, 'dataSize').mockResolvedValue(450 * MiB + 1); now += 60_001;
    await expect(service.put(auth(), id, 1, chunk(3))).rejects.toMatchObject({ category: 'quota', retryAt: expect.any(Number) }); await expect(service.put(auth(), id, 0, chunk(2))).resolves.toMatchObject({ indices: [0] }); expect(chunks.rows.size).toBe(1);
  });
  test('cleanup writes a files-cluster ledger only when something ended', async () => {
    const service = make(); await upload(service); const write = jest.spyOn(records, 'replace');
    await service.cleanup(); expect(write).not.toHaveBeenCalled(); now += DAY_MS; await service.cleanup(); await service.cleanup(); expect(write).toHaveBeenCalledTimes(1);
  });
  test('a compare-and-swap retry does not send the chunk bytes again', async () => {
    const service = make(); const id = (await create(service)).context.transferId; const put = jest.spyOn(chunks, 'put'); records.refuse = 3;
    await service.put(auth(), id, 0, wire(2)); expect(put).toHaveBeenCalledTimes(1); await expect(chunks.get(id, 0)).resolves.toEqual(wire(2));
  });

  describe('files cluster outage', () => {
    const outage = () => { const spies = (['read', 'locate', 'replace', 'listedChunks', 'usage'] as const).map(name => jest.spyOn(records, name).mockRejectedValue(lost())); jest.spyOn(records, 'accounts').mockImplementation(() => { throw lost(); }); return spies; };
    test('a transfer of the main store works to the end', async () => {
      const id = (await create(make(false))).context.transferId; const service = make(); outage();
      await service.put(auth(), id, 'manifest', wire(1, 80)); await service.put(auth(), id, 0, wire(2)); await service.complete(auth(), id);
      await expect(service.chunk(auth(bob), id, 0)).resolves.toEqual(wire(2)); await expect(service.status(auth(mallory), id)).rejects.toThrow('authorization');
      await service.cancel(auth(bob), id); expect(v2().transfers[0].releasedAt).toBe(now); await expect(service.cancel(auth(), id)).resolves.toMatchObject({ state: 'canceled' });
    });
    test('a transfer the main store does not have answers storage for every call, and nothing is written or deleted', async () => {
      const service = make(); const id = await upload(service); const unlisted = { account: 'account-a', transferId: randomUUID(), index: 0, object: wire(1), purgeAt: new Date(now) }; await chunks.put(unlisted); now += ORPHAN_AGE + 1;
      const stored = () => JSON.stringify([[...records.rows], [...chunks.rows]]), before = stored(); outage(); const write = jest.spyOn(main, 'replace'), remove = jest.spyOn(chunks, 'deleteKeys'), drop = jest.spyOn(chunks, 'deleteTransfer');
      for (const run of [() => service.status(auth(bob), id), () => service.chunk(auth(bob), id, 0), () => service.put(auth(), id, 0, wire(2)), () => service.complete(auth(), id), () => service.cancel(auth(), id), () => service.cancel(auth(bob), id), () => create(service), () => service.cleanup()]) { await expect(run()).rejects.toMatchObject({ category: 'storage' }); now += 60_000; }
      expect(stored()).toBe(before); for (const spy of [write, remove, drop]) expect(spy).not.toHaveBeenCalled();
    });
    test('store = main: creates do not touch the files cluster', async () => { const spies = outage(); await expect(create(make(false))).resolves.toBeDefined(); for (const spy of spies) expect(spy).not.toHaveBeenCalled(); });
    test('after a failure calls skip the cluster for a short time; then it is used again', async () => {
      const service = make(); const recent = await upload(service); const old = (await create(make(false))).context.transferId; const spies = outage(), locate = spies[1];
      for (let n = 0; n < 5; n++) await service.status(auth(), old); expect(locate).toHaveBeenCalledTimes(1);
      await expect(service.status(auth(), recent)).rejects.toMatchObject({ category: 'storage' }); expect(locate).toHaveBeenCalledTimes(1);
      jest.restoreAllMocks(); await expect(service.status(auth(), recent)).rejects.toMatchObject({ category: 'storage' });
      now += BACK_OFF.first; await expect(service.status(auth(), recent)).resolves.toMatchObject({ state: 'available' }); await expect(create(service)).resolves.toBeDefined();
    });
  });
});

describe('back-off after a files cluster failure', () => {
  let store: SplitFileLedgerPersistence, records: MemoryRecords, locate: jest.SpyInstance;
  beforeEach(() => { now = 1_000_000; records = new MemoryRecords(); store = new SplitFileLedgerPersistence(records, new MemoryChunks(), undefined, () => now); locate = jest.spyOn(records, 'locate').mockRejectedValue(lost()); });
  const refused = () => expect(store.locate('x')).rejects.toMatchObject({ category: 'storage' });
  test('the pause doubles while the cluster stays down, is bounded, and starts small again after a success', async () => {
    let calls = 0;
    for (const pause of [2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) { await refused(); expect(locate).toHaveBeenCalledTimes(++calls); now += pause - 1; await refused(); expect(locate).toHaveBeenCalledTimes(calls); now += 1; }
    locate.mockResolvedValueOnce(undefined); await expect(store.locate('x')).resolves.toBeUndefined();
    await refused(); now += BACK_OFF.first; locate.mockResolvedValueOnce(undefined); await expect(store.locate('x')).resolves.toBeUndefined();
  });
  test('failures that were already under way count once', async () => { await Promise.all([refused(), refused(), refused()]); expect(locate).toHaveBeenCalledTimes(3); now += BACK_OFF.first; await refused(); expect(locate).toHaveBeenCalledTimes(4); });
  test('after the pause one call tries the cluster; the others do not wait for it', async () => {
    await refused(); now += BACK_OFF.first; let answer!: () => void; locate.mockImplementationOnce(() => new Promise(resolve => { answer = () => resolve(undefined); }));
    const trial = store.locate('x'); await refused(); expect(locate).toHaveBeenCalledTimes(2); answer(); await expect(trial).resolves.toBeUndefined();
    locate.mockResolvedValue(undefined); await expect(store.locate('x')).resolves.toBeUndefined();
  });
  test('a conflict is an answer, not a failure', async () => { locate.mockRejectedValue(new FileError('conflict')); for (let n = 0; n < 2; n++) await expect(store.locate('x')).rejects.toMatchObject({ category: 'conflict' }); expect(locate).toHaveBeenCalledTimes(2); });
  test.each([['server selection', new MongoServerSelectionError('none', {} as never)], ['network', lost()], ['socket timeout', new MongoNetworkTimeoutError('slow')], ['pool cleared', new PoolClearedError({ address: 'host' })]])('%s pauses every call', async (_name, error) => {
    locate.mockRejectedValue(error); await refused(); await refused(); expect(locate).toHaveBeenCalledTimes(1);
  });
  test.each([['time limit', new MongoServerError({ code: 50, codeName: 'MaxTimeMSExpired', message: 'slow' })], ['pool wait', poolWait()], ['missing index', new MongoServerError({ code: 2, message: 'bad hint' })], ['other', new Error('other')]])('%s fails only its own call', async (_name, error) => {
    locate.mockRejectedValueOnce(error); await refused(); locate.mockResolvedValue(undefined); await expect(store.locate('x')).resolves.toBeUndefined();
  });
  test('a pool wait during the trial call neither ends nor lengthens the pause; an answer with an error ends it', async () => {
    await refused(); now += BACK_OFF.first; locate.mockRejectedValueOnce(poolWait()); await refused();
    await refused(); expect(locate).toHaveBeenCalledTimes(3); now += 2 * BACK_OFF.first - 1; await refused(); expect(locate).toHaveBeenCalledTimes(3);
    now += 1; locate.mockRejectedValueOnce(new MongoServerError({ code: 50, message: 'slow' })); await refused(); locate.mockResolvedValue(undefined); await expect(store.locate('x')).resolves.toBeUndefined();
  });
});
