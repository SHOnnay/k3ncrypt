import { randomUUID } from 'crypto';
import { Binary, MongoClient, type Db } from 'mongodb';
import { applyFilesMigrations } from '../db/filesMigrations';
import { DAY_MS } from '../db/retention';
import { FILES_COLLECTIONS, MongoChunkStore, MongoLedgerRecords, chunkKey } from './filesStore';
import { FIRST_CHUNK, IDLE_UPLOAD, RELEASE_GRACE, type StoredFile } from './fileLedger';

// Real, disposable loopback Mongo only. Never Atlas.
const uri = process.env.K3NCRYPT_FILE_READ_MONGO_URI;
const suite = uri?.startsWith('mongodb://127.0.0.1:') ? describe : describe.skip;
const wire = (n: number, size = 262_160) => ({ nonce: Buffer.alloc(12, n).toString('base64url'), ciphertext: Buffer.alloc(size, n).toString('base64url') });

suite('files store on real Mongo', () => {
  let client: MongoClient, database: Db, chunks: MongoChunkStore, records: MongoLedgerRecords; const name = `k3n_209d_store_${randomUUID().slice(0, 8)}`;
  beforeAll(async () => { client = await new MongoClient(uri!).connect(); database = client.db(name); await applyFilesMigrations(database); await applyFilesMigrations(database); chunks = new MongoChunkStore(database); records = new MongoLedgerRecords(database); });
  afterEach(async () => { for (const c of Object.values(FILES_COLLECTIONS)) await database.collection(c).deleteMany({}); });
  afterAll(async () => { await database?.dropDatabase(); await client?.close(); });
  const write = (transferId: string, index = 0, n = 1) => ({ account: 'account-a', transferId, index, object: wire(n), purgeAt: new Date(Date.now() + DAY_MS) });
  const file = (extra: Partial<StoredFile> = {}): StoredFile => ({ version: 2, context: { transferId: randomUUID() } as StoredFile['context'], createdAt: Date.now(), expiresAt: Date.now() + 7 * DAY_MS, state: 'available', indices: [], reserved: 1000, chunks: {}, ...extra });

  test('the migration creates the unique transfer index and a TTL index on both collections', async () => {
    const indexes = async (c: string) => Object.fromEntries((await database.collection(c).indexes()).map(i => [i.name, i]));
    const ledgers = await indexes(FILES_COLLECTIONS.ledgers), stored = await indexes(FILES_COLLECTIONS.chunks);
    expect(ledgers['transfers.context.transferId_1']).toMatchObject({ unique: true, partialFilterExpression: { 'transfers.0': { $exists: true } } });
    expect(ledgers.purgeAt_1.expireAfterSeconds).toBe(0); expect(stored.purgeAt_1.expireAfterSeconds).toBe(0);
    expect(stored).toHaveProperty('account_1_transferId_1');
  });
  test('a chunk is raw binary in its own document and comes back byte for byte; Mongo deletes it when due', async () => {
    const id = randomUUID(); await chunks.put(write(id));
    const row = await database.collection(FILES_COLLECTIONS.chunks).findOne({ _id: chunkKey(id, 0) as never });
    expect(Object.keys(row!).sort()).toEqual(['_id', 'account', 'data', 'index', 'nonce', 'purgeAt', 'storedAt', 'transferId']);
    expect(row!.data).toBeInstanceOf(Binary); expect((row!.data as Binary).length()).toBe(262_160); expect(row!.storedAt).toBeInstanceOf(Date);
    await expect(chunks.get(id, 0)).resolves.toEqual(wire(1)); await expect(chunks.get(id, 1)).resolves.toBeUndefined();
    await database.collection(FILES_COLLECTIONS.chunks).updateOne({}, { $set: { purgeAt: new Date(Date.now() - 1000) } });
    for (let n = 0; n < 40 && await chunks.get(id, 0); n++) await new Promise(r => setTimeout(r, 250));
    await expect(chunks.get(id, 0)).resolves.toBeUndefined();
  }, 20_000);
  test('put: equal retry refreshes the age, other bytes or nonce conflict; deletes stay inside one transfer and age', async () => {
    const id = randomUUID(), other = randomUUID(); await chunks.put(write(id)); await chunks.put(write(id, 1, 2)); await chunks.put(write(other));
    const aged = () => database.collection(FILES_COLLECTIONS.chunks).updateMany({}, { $set: { storedAt: new Date(0) } });
    await aged(); await chunks.put(write(id));
    await expect(chunks.put({ ...write(id), object: { ...wire(1), nonce: wire(3).nonce } })).rejects.toMatchObject({ category: 'conflict' });
    await expect(chunks.put({ ...write(id), object: { ...wire(3), nonce: wire(1).nonce } })).rejects.toMatchObject({ category: 'conflict' });
    expect((await chunks.keys()).sort()).toEqual([chunkKey(id, 0), chunkKey(id, 1), chunkKey(other, 0)].sort());
    await expect(chunks.deleteKeys([chunkKey(id, 0), chunkKey(id, 1)], new Date(Date.now() - 60_000))).resolves.toBe(1);
    await chunks.deleteTransfer('account-a', id); await expect(chunks.keys()).resolves.toEqual([chunkKey(other, 0)]);
  });
  test('ledger: compare-and-swap on revision, no chunk bytes, 8-day purge cap, listed chunks', async () => {
    const f = file({ chunks: { 0: { nonce: 'n', bytes: 1 }, 7: { nonce: 'm', bytes: 1 } } }); const first = { _id: 'account-a', revision: 1, transfers: [f] };
    await expect(records.replace(undefined, first)).resolves.toBe(true); await expect(records.replace(undefined, first)).resolves.toBe(false);
    await expect(records.replace({ ...first, revision: 5 }, { ...first, revision: 6 })).resolves.toBe(false);
    await expect(records.replace(first, { ...first, revision: 2 })).resolves.toBe(true);
    expect(await records.read('account-a')).toMatchObject({ revision: 2 }); expect(await records.locate(f.context.transferId)).toMatchObject({ _id: 'account-a' }); expect(await records.locate(randomUUID())).toBeUndefined();
    const row = await database.collection(FILES_COLLECTIONS.ledgers).findOne({}); expect(row).not.toHaveProperty('objects');
    expect(Math.abs(row!.purgeAt.getTime() - (f.expiresAt + DAY_MS))).toBeLessThan(5_000);
    await expect(records.listedChunks()).resolves.toEqual(new Set([chunkKey(f.context.transferId, 0), chunkKey(f.context.transferId, 7)]));
    const accounts: string[] = []; for await (const a of records.accounts()) accounts.push(a); expect(accounts).toEqual(['account-a']);
  });
  test('usage: reserved bytes of every sender with the times they free, and the measured data size', async () => {
    await expect(records.usage()).resolves.toEqual({ reserved: 0, young: 0, frees: [] });
    const early = file({ reserved: 300, releasedAt: Date.now() }), late = file({ reserved: 500, young: true }), idle = file({ state: 'incomplete', reserved: 40, activeAt: Date.now(), chunks: { 0: { nonce: 'n', bytes: 1 } } }), empty = file({ state: 'incomplete', reserved: 7, activeAt: Date.now() + RELEASE_GRACE });
    await records.replace(undefined, { _id: 'account-a', revision: 1, transfers: [late, file({ reserved: 0, state: 'canceled' })] });
    await records.replace(undefined, { _id: 'account-b', revision: 1, transfers: [early, idle, empty] });
    const usage = await records.usage(); expect(usage).toMatchObject({ reserved: 847, young: 500 }); expect(usage.frees.map(f => [f.bytes, f.young])).toEqual([[300, 0], [7, 0], [40, 0], [500, 500]]);
    for (const [free, exact] of [[usage.frees[0], early.releasedAt! + RELEASE_GRACE], [usage.frees[1], empty.activeAt! + FIRST_CHUNK], [usage.frees[2], idle.activeAt! + IDLE_UPLOAD], [usage.frees[3], late.expiresAt]] as const) { expect(free.at).toBeGreaterThanOrEqual(exact); expect(free.at - exact).toBeLessThan(10 * 60_000); }
    await chunks.put(write(randomUUID())); expect(await records.dataSize()).toBeGreaterThan(262_160);
  });
  test('a missing index fails lookups and the size check that every create needs', async () => {
    const bare = client.db(`${name}_bare`); const other = new MongoLedgerRecords(bare);
    try {
      await expect(other.dataSize()).rejects.toThrow(); await applyFilesMigrations(bare); await expect(other.dataSize()).resolves.toEqual(expect.any(Number));
      await bare.collection(FILES_COLLECTIONS.chunks).dropIndex('purgeAt_1'); await expect(other.dataSize()).rejects.toThrow();
      await other.replace(undefined, { _id: 'account-a', revision: 1, transfers: [file()] }); await bare.collection(FILES_COLLECTIONS.ledgers).dropIndex('transfers.context.transferId_1'); await expect(other.locate(randomUUID())).rejects.toThrow();
    } finally { await bare.dropDatabase(); }
  });
  test('every write carries a server time limit', async () => {
    const watched = await new MongoClient(uri!, { monitorCommands: true }).connect(); const limits: unknown[] = [];
    watched.on('commandStarted', e => { if (['insert', 'update', 'delete'].includes(e.commandName)) limits.push(e.command.maxTimeMS); });
    try {
      const c = new MongoChunkStore(watched.db(name)), l = new MongoLedgerRecords(watched.db(name)), id = randomUUID(), first = { _id: 'account-t', revision: 1, transfers: [] };
      await c.put(write(id)); await c.put(write(id)); await l.replace(undefined, first); await l.replace(first, { ...first, revision: 2 }); await c.deleteKeys([chunkKey(id, 0)], new Date(0)); await c.deleteTransfer('account-a', id);
      expect(limits).toEqual(Array(7).fill(5000));
    } finally { await watched.close(); }
  });
});
