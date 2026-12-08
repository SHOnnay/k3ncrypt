import { randomUUID } from 'crypto';
import type { Db } from 'mongodb';
import { FILE_LIMITS as L, exact, reservationBytes, sealed, validateFileContext, type FileBinding, type FileStatus, type WireObject } from '../../service/src/files/protocol';
import type { AuthenticatedContext } from '../security/authorizationContext';
import { ledgerPurgeAt } from '../db/retention';
/** releasedAt (K3-209): server-only; set once by the recipient's release, never part of the status answer. */
export interface StoredFile extends FileStatus { reserved: number; chunks: Record<string, { nonce: string; bytes: number }>; releasedAt?: number; }
/**
 * K3-209 option A: after the recipient's release the ciphertext stays readable this long, so a save that fails after the
 * release (or the recipient's retry) can still fetch it. Then reads see 'expired' and the next commit frees quota and bytes.
 */
export const RELEASE_GRACE = 10 * 60 * 1000;
const goneAt = (f: StoredFile): number => f.releasedAt === undefined ? f.expiresAt : Math.min(f.expiresAt, f.releasedAt + RELEASE_GRACE);
export interface FileObjectWrite { transferId: string; index: number; value: WireObject; }
export interface FileLedger { _id: string; revision: number; transfers: StoredFile[]; }
export interface FileLedgerPersistence { read(account: string): Promise<FileLedger | undefined>; locate(id: string): Promise<FileLedger | undefined>; replace(before: FileLedger | undefined, after: FileLedger, object?: FileObjectWrite): Promise<boolean>; object(account: string, transferId: string, index: number): Promise<WireObject | undefined>; accounts(): AsyncIterable<string>; }
export class FileError extends Error { constructor(readonly category: 'authorization' | 'limits' | 'quota' | 'conflict' | 'incomplete' | 'expired' | 'canceled' | 'storage', readonly retryAt?: number) { super(`File transfer: ${category}.`); } }
const deny = (): never => { throw new FileError('authorization'); };
const view = (f: StoredFile): FileStatus => ({ version: 2, context: { ...f.context }, createdAt: f.createdAt, expiresAt: f.expiresAt, state: f.state, indices: Object.keys(f.chunks).map(Number).sort((a, b) => a - b), ...(f.manifest ? { manifest: { ...f.manifest } } : {}) });
/**
 * K3-212: when a stored-bytes quota refusal ends: the expiry of the sender's own file after which at least `needed`
 * bytes are free (files expire 24 h after creation). Undefined when expiries alone never free enough.
 */
const storedSpaceFreesAt = (transfers: readonly StoredFile[], needed: number): number | undefined => {
    let freed = 0;
    for (const f of [...transfers].filter(t => t.reserved > 0).sort((a, b) => goneAt(a) - goneAt(b))) {
        freed += f.reserved;
        if (freed >= needed) return goneAt(f);
    }
    return undefined;
};
/** Each account is ONE bounded Mongo document: quota reservation, state and bytes commit together, even without replica-set transactions. */
export class FileLedgerService {
    constructor(private readonly persistence: FileLedgerPersistence, private readonly identity: (conversation: string, participant: string) => Promise<string | undefined>, private readonly now: () => number = Date.now) {}
    private expire(ledger: FileLedger): void {
        for (const f of ledger.transfers) if (goneAt(f) <= this.now()) { f.state = 'expired'; f.reserved = 0; f.chunks = {}; delete f.manifest; }
        ledger.transfers = ledger.transfers.filter(f => f.expiresAt + L.TRANSFER_EXPIRY > this.now());
    }
    private async atomic<T>(account: string, change: (value: FileLedger) => T | Promise<T>, object?: FileObjectWrite, beforeCommit?: () => Promise<void>): Promise<T> {
        for (let n = 0; n < 12; n++) {
            const before = await this.persistence.read(account);
            const after: FileLedger = before ? structuredClone(before) : { _id: account, revision: 0, transfers: [] };
            this.expire(after); const result = await change(after); after.revision++;
            await beforeCommit?.();
            if (await this.persistence.replace(before, after, object)) return result;
        }
        throw new FileError('storage');
    }
    private async revalidate(auth: AuthenticatedContext): Promise<void> {
        if (auth.expiresAt <= this.now()) deny();
        await auth.deviceTrust.assertTrusted();
        if (auth.expiresAt <= this.now()) deny();
    }
    private async trusted(auth: AuthenticatedContext, permission: import('../security/authorizationContext').AttachmentPermission): Promise<void> {
        if (!auth.accountIdentityReference || auth.expiresAt <= this.now() || !auth.permissions.includes(permission)) deny();
        await this.revalidate(auth);
        if (!auth.identityReference || await this.identity(auth.conversationId, auth.participantId) !== auth.identityReference) deny();
    }
    private authorize(auth: AuthenticatedContext, f: StoredFile, owner: boolean): void {
        const c = f.context;
        if (c.conversationId !== auth.conversationId) deny();
        const isSender = auth.participantId === c.senderParticipantId && auth.identityReference === c.senderIdentityReference;
        const isRecipient = auth.participantId === c.recipientParticipantId && auth.identityReference === c.recipientIdentityReference;
        if (owner ? !isSender : !isSender && !isRecipient) deny();
    }
    async create(auth: AuthenticatedContext, input: { version: 2; binding: FileBinding; fileSize: number }): Promise<FileStatus> {
        await this.trusted(auth, 'attachment:create');
        try { exact(input, ['version', 'binding', 'fileSize']); exact(input.binding, ['conversationId', 'senderParticipantId', 'recipientParticipantId', 'senderIdentityReference', 'recipientIdentityReference']); } catch { throw new FileError('limits'); }
        const context = { ...input.binding, transferId: randomUUID(), fileSize: input.fileSize, chunkSize: L.MAX_CHUNK_SIZE, chunkCount: Math.ceil(input.fileSize / L.MAX_CHUNK_SIZE) };
        if (input.version !== 2) throw new FileError('limits');
        try { validateFileContext(context); } catch { throw new FileError('limits'); }
        if (context.conversationId !== auth.conversationId || context.senderParticipantId !== auth.participantId || context.senderIdentityReference !== auth.identityReference || await this.identity(context.conversationId, context.recipientParticipantId) !== context.recipientIdentityReference) deny();
        const reserved = reservationBytes(context.fileSize, context.chunkCount);
        const result = await this.atomic(auth.accountIdentityReference!, ledger => {
            const stored = ledger.transfers.reduce((s, f) => s + f.reserved, 0);
            const active = ledger.transfers.filter(f => f.state === 'incomplete');
            if (ledger.transfers.length >= L.MAX_RECORDS || active.length >= L.MAX_ACTIVE_TRANSFERS || active.reduce((s, f) => s + f.reserved, 0) + reserved > L.MAX_INCOMPLETE_BYTES_PER_USER) throw new FileError('quota');
            if (stored + reserved > L.MAX_STORED_BYTES_PER_USER) throw new FileError('quota', storedSpaceFreesAt(ledger.transfers, stored + reserved - L.MAX_STORED_BYTES_PER_USER));
            const createdAt = this.now(); const f: StoredFile = { version: 2, context, createdAt, expiresAt: createdAt + L.TRANSFER_EXPIRY, state: 'incomplete', indices: [], reserved, chunks: {} };
            ledger.transfers.push(f); return view(f);
        }, undefined, () => this.revalidate(auth));
        await this.revalidate(auth);
        return result;
    }
    private async access<T>(auth: AuthenticatedContext, id: string, permission: 'attachment:read' | 'attachment:write' | 'attachment:delete', action: (f: StoredFile, account: string) => T | Promise<T>, object?: FileObjectWrite, refreshReadResult = false): Promise<T> {
        await this.trusted(auth, permission);
        if (!/^[0-9a-f-]{36}$/.test(id)) deny();
        const ledger = await this.persistence.locate(id); if (!ledger) deny();
        if (permission === 'attachment:read') {
            // A download must not depend on a majority-journal write or contend with
            // uploading chunks. Expiry is projected exactly as for a mutation; only
            // mutations/background cleanup reclaim storage. Never mutate the snapshot.
            const snapshot = structuredClone(ledger); this.expire(snapshot);
            const f = snapshot.transfers.find(t => t.context.transferId === id); if (!f) deny();
            this.authorize(auth, f, false);
            const result = await action(f, ledger._id);
            // Replace the removed CAS serialization point with a read-only fence.
            // A cancel/expiry committed while ciphertext was fetched must win;
            // unrelated ledger mutations must not fail an authorized download.
            const latest = await this.persistence.read(ledger._id); if (!latest) deny();
            const checked = structuredClone(latest); this.expire(checked);
            const current = checked.transfers.find(t => t.context.transferId === id); if (!current) deny();
            this.authorize(auth, current, false);
            await this.revalidate(auth);
            // The trust lookup is asynchronous: project time expiry again before release.
            this.expire(checked);
            if (!checked.transfers.includes(current)) deny();
            // Status includes mutable chunk/manifest progress, not just state.
            // Project it from the final authorized snapshot without refetching ciphertext.
            return !refreshReadResult && current.state === f.state ? result : action(current, ledger._id);
        }
        const checkWriteExpiry = (): void => {
            const f = ledger.transfers.find(t => t.context.transferId === id);
            if (permission === 'attachment:write' && f) this.live(f);
        };
        // K3-209: a delete may also come from the bound recipient (release after download); cancel() narrows it by role.
        const result = await this.atomic(ledger._id, current => { const f = current.transfers.find(t => t.context.transferId === id); if (!f) deny(); this.authorize(auth, f, permission !== 'attachment:delete'); return action(f, ledger._id); }, object, async () => { await this.revalidate(auth); checkWriteExpiry(); });
        await this.revalidate(auth);
        checkWriteExpiry();
        return result;
    }
    private live(f: StoredFile): void { if (f.state === 'expired' || goneAt(f) <= this.now()) throw new FileError('expired'); if (f.state === 'canceled') throw new FileError('canceled'); }
    status(auth: AuthenticatedContext, id: string): Promise<FileStatus> { return this.access(auth, id, 'attachment:read', f => { const result = view(f); if (auth.participantId !== f.context.senderParticipantId && f.state !== 'available') delete result.manifest; return result; }, undefined, true); }
    put(auth: AuthenticatedContext, id: string, index: 'manifest' | number, object: WireObject): Promise<FileStatus> {
        return this.access(auth, id, 'attachment:write', async (f, account) => {
            this.live(f);
            const max = index === 'manifest' ? L.MAX_METADATA_SIZE : Math.min(f.context.chunkSize, f.context.fileSize - index * f.context.chunkSize) + 16;
            if (index !== 'manifest' && (!Number.isInteger(index) || index < 0 || index >= f.context.chunkCount)) throw new FileError('limits');
            let size: number; try { size = sealed(object, max).ciphertext.length; } catch { throw new FileError('limits'); }
            if (index !== 'manifest' && size !== max) throw new FileError('limits');
            const existing = index === 'manifest' ? f.manifest : f.chunks[String(index)] ? await this.persistence.object(account, id, index) : undefined;
            if (existing) { if (existing.nonce !== object.nonce || existing.ciphertext !== object.ciphertext) throw new FileError('conflict'); return view(f); }
            if (f.state !== 'incomplete') throw new FileError('conflict');
            // A repeated nonce for distinct objects is never accepted, including manifest/chunk overlap.
            if ([...(f.manifest ? [f.manifest] : []), ...Object.values(f.chunks)].some(v => v.nonce === object.nonce)) throw new FileError('conflict');
            if (index === 'manifest') f.manifest = { ...object }; else f.chunks[String(index)] = { nonce: object.nonce, bytes: size }; return view(f);
        }, index === 'manifest' ? undefined : { transferId: id, index, value: object });
    }
    complete(auth: AuthenticatedContext, id: string): Promise<FileStatus> { return this.access(auth, id, 'attachment:write', f => { this.live(f); if (!f.manifest || Object.keys(f.chunks).length !== f.context.chunkCount || Array.from({ length: f.context.chunkCount }, (_, i) => f.chunks[String(i)]).some(v => !v)) throw new FileError('incomplete'); f.state = 'available'; return view(f); }); }
    chunk(auth: AuthenticatedContext, id: string, index: number): Promise<WireObject> { return this.access(auth, id, 'attachment:read', async (f, account) => { this.live(f); if (auth.participantId !== f.context.recipientParticipantId) deny(); if (f.state !== 'available') throw new FileError('incomplete'); if (!Number.isInteger(index) || index < 0 || index >= f.context.chunkCount || !f.chunks[String(index)]) throw new FileError('limits'); const object = await this.persistence.object(account, id, index); if (!object) throw new FileError('storage'); return object; }); }
    /**
     * Sender: cancel (any state). K3-209 option A: the bound recipient (same conversation, participant and identity,
     * already authorized to read this file) releases a fully uploaded file after its verified download. The copy stays
     * readable for RELEASE_GRACE, then ends as if expired; the next commit frees the reservation and stored bytes. The
     * recipient can never touch an incomplete upload; after a cancel or expiry its release changes nothing.
     */
    cancel(auth: AuthenticatedContext, id: string): Promise<FileStatus> {
        return this.access(auth, id, 'attachment:delete', f => {
            const sender = auth.participantId === f.context.senderParticipantId && auth.identityReference === f.context.senderIdentityReference;
            if (!sender) {
                if (f.state === 'incomplete') deny();
                // Start the grace window once; a repeat never extends it. The answer stays today's 'available' status.
                if (f.state === 'available' && f.releasedAt === undefined) f.releasedAt = this.now();
                return view(f);
            }
            if (f.state !== 'expired') f.state = 'canceled';
            f.reserved = 0; f.chunks = {}; delete f.manifest; return view(f);
        });
    }
    async cleanup(): Promise<void> { for await (const account of this.persistence.accounts()) await this.atomic(account, () => undefined); }
}
interface MongoLedger extends FileLedger { objects?: Record<string, Record<string, WireObject>>; purgeAt?: Date; }
export class MongoFileLedgerPersistence implements FileLedgerPersistence {
    private readonly collection;
    constructor(database: Db) { this.collection = database.collection<MongoLedger>('file_ledgers_v2'); }
    async read(account: string): Promise<FileLedger | undefined> { return await this.collection.findOne({ _id: account }, { projection: { objects: 0 }, maxTimeMS: 5000 }) ?? undefined; }
    async locate(id: string): Promise<FileLedger | undefined> { return await this.collection.findOne({ 'transfers.context.transferId': id, 'transfers.0': { $exists: true } }, { projection: { objects: 0 }, hint: 'transfers.context.transferId_1', maxTimeMS: 5000 }) ?? undefined; }
    async object(account: string, transferId: string, index: number): Promise<WireObject | undefined> {
        const path = `objects.${transferId}.chunk-${index}`;
        const document = await this.collection.findOne({ _id: account }, { projection: { _id: 0, [path]: 1 }, maxTimeMS: 5000 });
        return document?.objects?.[transferId]?.[`chunk-${index}`];
    }
    async replace(before: FileLedger | undefined, after: FileLedger, object?: FileObjectWrite): Promise<boolean> {
        if (before) {
            // P0-2: a TTL index on purgeAt hard-deletes the account ledger once its last transfer has aged out.
            const set: Record<string, unknown> = { revision: after.revision, transfers: after.transfers, purgeAt: ledgerPurgeAt(after.transfers) };
            if (object) set[`objects.${object.transferId}.chunk-${object.index}`] = object.value;
            const unset: Record<string, ''> = {};
            for (const old of before.transfers) if (old.reserved > 0 && !after.transfers.some(f => f.context.transferId === old.context.transferId && f.reserved > 0)) unset[`objects.${old.context.transferId}`] = '';
            // The same single-document CAS commits ciphertext, geometry, quota and cleanup. Only one chunk crosses the application boundary.
            return (await this.collection.updateOne({ _id: before._id, revision: before.revision }, { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) }, { writeConcern: { w: 'majority', j: true }, maxTimeMS: 5000 })).modifiedCount === 1;
        }
        try { await this.collection.insertOne({ ...after, purgeAt: ledgerPurgeAt(after.transfers) }, { writeConcern: { w: 'majority', j: true } }); return true; } catch (e) { if (e && typeof e === 'object' && 'code' in e && e.code === 11000) return false; throw e; }
    }
    async *accounts(): AsyncIterable<string> { for await (const v of this.collection.find({}, { projection: { _id: 1 } })) yield v._id; }
}
