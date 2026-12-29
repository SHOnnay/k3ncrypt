import { randomUUID } from 'crypto';
import { FileError, type FileLedger, type StoredFile } from './fileLedger';
import { ORPHAN_AGE, SplitFileLedgerPersistence, chunkKey, type ChunkStore, type ChunkWrite, type LedgerRecords, type LedgerUsage } from './filesStore';
import type { WireObject } from '../../service/src/files/protocol';
import { DAY_MS } from '../db/retention';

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
  async usage(): Promise<LedgerUsage> { return { reserved: 0, frees: [] }; }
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
