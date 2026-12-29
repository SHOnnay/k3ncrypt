import { Binary, MongoDriverError, MongoNetworkError, MongoServerSelectionError, type Collection, type Db } from 'mongodb';
import { b64, type WireObject } from '../../service/src/files/protocol';
import { DAY_MS, FILES_LEDGER_MAX_MS, ledgerPurgeAt } from '../db/retention';
import { FIRST_CHUNK, FileError, IDLE_UPLOAD, RELEASE_GRACE, type FileLedger, type FileLedgerPersistence, type FileObjectWrite } from './fileLedger';

/** K3-209 D (ADR 0011): the separate files cluster. Ledgers and ciphertext chunks live in their own collections. */
export const FILES_COLLECTIONS = Object.freeze({ ledgers: 'file_ledgers_v3', chunks: 'file_chunks_v3' });
/** A chunk the ledger never listed (its commit failed) is deleted once it is this old. */
export const ORPHAN_AGE = 10 * 60 * 1000;
/** After the connection to the files cluster fails it is left alone this long (ms), doubling up to `most` while it stays down. */
export const BACK_OFF = Object.freeze({ first: 2_000, most: 30_000 });
const FREES_STEP = 10 * 60 * 1000;
export const chunkKey = (transferId: string, index: number): string => `${transferId}:${index}`;

export interface ChunkWrite { account: string; transferId: string; index: number; object: WireObject; purgeAt: Date; }
/** The seam for a later object store: only ciphertext chunks pass here, never keys, names or quota. */
export interface ChunkStore {
    /** Same nonce and bytes as a stored chunk: a retry, accepted and young again. Different ones: FileError 'conflict'. */
    put(chunk: ChunkWrite): Promise<void>;
    get(transferId: string, index: number): Promise<WireObject | undefined>;
    deleteTransfer(account: string, transferId: string): Promise<void>;
    keys(): Promise<string[]>;
    deleteKeys(keys: readonly string[], storedBefore: Date): Promise<number>;
}
/** Reserved bytes of all senders and of young accounts among them, and when they free (times rounded up, oldest first). */
export interface LedgerUsage { reserved: number; young: number; frees: Array<{ at: number; bytes: number; young: number }>; }
export interface LedgerRecords {
    read(account: string): Promise<FileLedger | undefined>;
    locate(id: string): Promise<FileLedger | undefined>;
    replace(before: FileLedger | undefined, after: FileLedger): Promise<boolean>;
    accounts(): AsyncIterable<string>;
    /** Keys of every chunk that a ledger lists. */
    listedChunks(): Promise<Set<string>>;
    usage(): Promise<LedgerUsage>;
    dataSize(): Promise<number>;
}

/** Server selection, network (socket timeouts too) and cleared-pool errors; a cleared pool is a network error to the driver. */
const connectionLost = (e: unknown): boolean => e instanceof MongoServerSelectionError || e instanceof MongoNetworkError;
/**
 * No transactions: a chunk is written first and the ledger lists it second; on cancel, expiry or release the ledger commits
 * first and the chunks go second. A crash in between leaves an unlisted chunk, which is never served: the reader needs the
 * ledger entry. deleteOrphanChunks() removes it, and the TTL index is the backstop.
 */
export class SplitFileLedgerPersistence implements FileLedgerPersistence {
    constructor(private readonly records: LedgerRecords, private readonly chunks: ChunkStore, private readonly unavailable: () => void = () => undefined, private readonly now: () => number = Date.now) {}
    /** Chunks already sent in this request: a compare-and-swap retry need not send the bytes again. */
    private readonly sent = new WeakSet<FileObjectWrite>();
    private pause = 0;
    private pausedUntil = 0;
    private trying = false;
    /**
     * A failure of the files cluster becomes one content-free 'storage' refusal; the driver error is dropped. A cluster that
     * is down costs 5 s per call, so after a lost connection calls are refused at once until the pause ends. Then one call tries
     * the cluster while the others are still refused.
     */
    private async guard<T>(run: () => Promise<T>): Promise<T> {
        const trial = this.pause > 0;
        if (trial && (this.trying || this.now() < this.pausedUntil)) { this.unavailable(); throw new FileError('storage'); }
        if (trial) this.trying = true;
        try { const value = await run(); this.pause = 0; return value; } catch (e) {
            // A FileError is a decision about the request: the cluster answered.
            if (e instanceof FileError) { this.pause = 0; throw e; }
            // Calls already under way when the pause began do not lengthen it.
            if (connectionLost(e)) { if (trial || !this.pause) { this.pause = Math.min(BACK_OFF.most, this.pause * 2 || BACK_OFF.first); this.pausedUntil = this.now() + this.pause; } }
            // An error the server sent (a time limit, a missing index) fails only this call. A full pool says nothing about the cluster.
            else if (!(e instanceof MongoDriverError)) this.pause = 0;
            this.unavailable(); throw new FileError('storage');
        } finally { if (trial) this.trying = false; }
    }
    read(account: string): Promise<FileLedger | undefined> { return this.guard(() => this.records.read(account)); }
    locate(id: string): Promise<FileLedger | undefined> { return this.guard(() => this.records.locate(id)); }
    object(_account: string, transferId: string, index: number): Promise<WireObject | undefined> { return this.guard(() => this.chunks.get(transferId, index)); }
    replace(before: FileLedger | undefined, after: FileLedger, object?: FileObjectWrite): Promise<boolean> {
        return this.guard(async () => {
            const target = object && after.transfers.find(f => f.context.transferId === object.transferId);
            if (object && !target) throw new FileError('storage');
            if (object && !this.sent.has(object)) {
                await this.chunks.put({ account: after._id, transferId: object.transferId, index: object.index, object: object.value, purgeAt: new Date(target!.expiresAt + DAY_MS) });
                this.sent.add(object);
            }
            if (!await this.records.replace(before, after)) return false;
            const freed = (before?.transfers ?? []).filter(old => old.reserved > 0 && !after.transfers.some(f => f.context.transferId === old.context.transferId && f.reserved > 0));
            // The commit already happened: a failed delete must not turn it into an error.
            await Promise.all(freed.map(f => this.chunks.deleteTransfer(after._id, f.context.transferId).catch(() => undefined)));
            return true;
        });
    }
    async *accounts(): AsyncIterable<string> {
        yield* await this.guard(async () => { const all: string[] = []; for await (const account of this.records.accounts()) all.push(account); return all; });
    }
    usage(): Promise<LedgerUsage> { return this.guard(() => this.records.usage()); }
    dataSize(): Promise<number> { return this.guard(() => this.records.dataSize()); }
    /** Chunk keys are read before the ledgers, so a chunk listed in between is never taken for an orphan. */
    deleteOrphanChunks(): Promise<number> {
        return this.guard(async () => {
            const keys = await this.chunks.keys(); if (!keys.length) return 0;
            const listed = await this.records.listedChunks(); const orphans = keys.filter(key => !listed.has(key));
            return orphans.length ? this.chunks.deleteKeys(orphans, new Date(this.now() - ORPHAN_AGE)) : 0;
        });
    }
}

interface ChunkDocument { _id: string; transferId: string; account: string; index: number; nonce: string; data: Binary; storedAt: Date; purgeAt: Date; }
const durable = { writeConcern: { w: 'majority' as const, j: true }, maxTimeMS: 5000 };
const duplicate = (e: unknown): boolean => !!e && typeof e === 'object' && 'code' in e && e.code === 11000;
export class MongoChunkStore implements ChunkStore {
    private readonly collection: Collection<ChunkDocument>;
    constructor(database: Db) { this.collection = database.collection<ChunkDocument>(FILES_COLLECTIONS.chunks); }
    async put({ account, transferId, index, object, purgeAt }: ChunkWrite): Promise<void> {
        const _id = chunkKey(transferId, index); const data = new Binary(Buffer.from(object.ciphertext, 'base64url'));
        for (let n = 0; n < 3; n++) {
            const storedAt = new Date();
            try { await this.collection.insertOne({ _id, transferId, account, index, nonce: object.nonce, data, storedAt, purgeAt }, durable); return; } catch (e) { if (!duplicate(e)) throw e; }
            // Making a retried chunk young again keeps the orphan cleanup away until the ledger lists it.
            if ((await this.collection.updateOne({ _id, account, nonce: object.nonce, data }, { $set: { storedAt } }, durable)).matchedCount === 1) return;
            if (await this.collection.findOne({ _id }, { projection: { _id: 1 }, maxTimeMS: 5000 })) throw new FileError('conflict');
        }
        throw new FileError('storage');
    }
    async get(transferId: string, index: number): Promise<WireObject | undefined> {
        const row = await this.collection.findOne({ _id: chunkKey(transferId, index) }, { projection: { _id: 0, nonce: 1, data: 1 }, maxTimeMS: 5000 });
        if (!row) return undefined;
        if (!(row.data instanceof Binary) || typeof row.nonce !== 'string') throw new FileError('storage');
        return { nonce: row.nonce, ciphertext: b64(row.data.buffer.subarray(0, row.data.length())) };
    }
    async deleteTransfer(account: string, transferId: string): Promise<void> { await this.collection.deleteMany({ account, transferId }, durable); }
    /** Answered from the _id index alone: the ciphertext is not read. */
    async keys(): Promise<string[]> { return (await this.collection.find({}, { projection: { _id: 1 }, hint: '_id_', maxTimeMS: 5000 }).toArray()).map(row => row._id); }
    async deleteKeys(keys: readonly string[], storedBefore: Date): Promise<number> { return (await this.collection.deleteMany({ _id: { $in: [...keys] }, storedAt: { $lt: storedBefore } }, durable)).deletedCount; }
}

interface LedgerDocument extends FileLedger { purgeAt?: Date; }
export class MongoLedgerRecords implements LedgerRecords {
    private readonly collection: Collection<LedgerDocument>;
    constructor(private readonly database: Db) { this.collection = database.collection<LedgerDocument>(FILES_COLLECTIONS.ledgers); }
    async read(account: string): Promise<FileLedger | undefined> { return await this.collection.findOne({ _id: account }, { maxTimeMS: 5000 }) ?? undefined; }
    async locate(id: string): Promise<FileLedger | undefined> { return await this.collection.findOne({ 'transfers.context.transferId': id, 'transfers.0': { $exists: true } }, { hint: 'transfers.context.transferId_1', maxTimeMS: 5000 }) ?? undefined; }
    async replace(before: FileLedger | undefined, after: FileLedger): Promise<boolean> {
        const purgeAt = ledgerPurgeAt(after.transfers, Date.now(), FILES_LEDGER_MAX_MS);
        if (before) return (await this.collection.updateOne({ _id: before._id, revision: before.revision }, { $set: { revision: after.revision, transfers: after.transfers, purgeAt } }, durable)).modifiedCount === 1;
        try { await this.collection.insertOne({ ...after, purgeAt }, durable); return true; } catch (e) { if (duplicate(e)) return false; throw e; }
    }
    async *accounts(): AsyncIterable<string> { for await (const row of this.collection.find({}, { projection: { _id: 1 }, maxTimeMS: 5000 })) yield row._id; }
    async listedChunks(): Promise<Set<string>> {
        const listed = new Set<string>();
        for await (const row of this.collection.find({}, { projection: { 'transfers.context.transferId': 1, 'transfers.chunks': 1 }, maxTimeMS: 5000 })) for (const f of row.transfers) for (const index of Object.keys(f.chunks)) listed.add(chunkKey(f.context.transferId, Number(index)));
        return listed;
    }
    async usage(): Promise<LedgerUsage> {
        // The same end as goneAt() in fileLedger.ts; $min skips what is null or missing.
        const idle = { $cond: [{ $eq: ['$transfers.state', 'incomplete'] }, { $add: ['$transfers.activeAt', { $cond: [{ $eq: ['$transfers.chunks', {}] }, FIRST_CHUNK, IDLE_UPLOAD] }] }, null] };
        const frees = await this.collection.aggregate<{ _id: number; bytes: number; young: number }>([
            { $unwind: '$transfers' }, { $match: { 'transfers.reserved': { $gt: 0 } } },
            { $project: { _id: 0, bytes: '$transfers.reserved', young: { $cond: [{ $eq: ['$transfers.young', true] }, '$transfers.reserved', 0] }, at: { $min: ['$transfers.expiresAt', { $add: ['$transfers.releasedAt', RELEASE_GRACE] }, idle] } } },
            { $group: { _id: { $multiply: [{ $ceil: { $divide: ['$at', FREES_STEP] } }, FREES_STEP] }, bytes: { $sum: '$bytes' }, young: { $sum: '$young' } } }, { $sort: { _id: 1 } },
        ], { maxTimeMS: 5000 }).toArray();
        return { reserved: frees.reduce((sum, f) => sum + f.bytes, 0), young: frees.reduce((sum, f) => sum + f.young, 0), frees: frees.map(f => ({ at: f._id, bytes: f.bytes, young: f.young })) };
    }
    /** Every create needs this figure, so nothing is stored on a cluster whose TTL or lookup index is missing. */
    async dataSize(): Promise<number> {
        for (const [name, needed] of [[FILES_COLLECTIONS.ledgers, ['purgeAt_1', 'transfers.context.transferId_1']], [FILES_COLLECTIONS.chunks, ['purgeAt_1']]] as const) {
            const present = (await this.database.collection(name).indexes({ maxTimeMS: 5000 })).map(index => index.name);
            if (needed.some(index => !present.includes(index))) throw new Error('Files store migration is missing.');
        }
        return (await this.database.command({ dbStats: 1, maxTimeMS: 5000 })).dataSize as number;
    }
}
