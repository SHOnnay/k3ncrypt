import { randomUUID } from 'crypto';
import type { Db } from 'mongodb';
import { FILE_LIMITS as L, exact, reservationBytes, sealed, validateFileContext, type FileBinding, type FileStatus, type WireObject } from '../../service/src/files/protocol';
import type { AuthenticatedContext } from '../security/authorizationContext';
import { DAY_MS, ledgerPurgeAt } from '../db/retention';
import { encodeAttachmentContext } from '../../service/src/attachments/portableContext';
import { RETENTION_DAYS, SPLIT_LIMITS, splitGeometryAllowed, splitReservationBytes } from './filesLimits';
/**
 * releasedAt (K3-209): server-only; set once by the recipient's release, never part of the status answer.
 * K3-209 D, server-only and on the files cluster only: retentionDays, the sender's choice (readers see it as expiresAt);
 * activeAt, create or last new chunk of an upload, removed when it completes; young, reserved by an account under 30 days old.
 */
export interface StoredFile extends FileStatus { reserved: number; chunks: Record<string, { nonce: string; bytes: number }>; releasedAt?: number; retentionDays?: number; activeAt?: number; young?: boolean; }
/**
 * K3-209 option A: after the recipient's release the ciphertext stays readable this long, so a save that fails after the
 * release (or the recipient's retry) can still fetch it. Then reads see 'expired' and the next commit frees quota and bytes.
 */
export const RELEASE_GRACE = 10 * 60 * 1000;
/** K3-209 D: an upload to the files cluster that gets no new chunk for this long is abandoned, whatever its retention. */
export const IDLE_UPLOAD = 2 * 60 * 60 * 1000;
/** Until its first chunk arrives an upload has only this long: an empty reservation costs its sender nothing. */
export const FIRST_CHUNK = 15 * 60 * 1000;
const endsAt = (f: StoredFile): number => f.releasedAt === undefined ? f.expiresAt : Math.min(f.expiresAt, f.releasedAt + RELEASE_GRACE);
const goneAt = (f: StoredFile): number => f.state === 'incomplete' && f.activeAt !== undefined ? Math.min(endsAt(f), f.activeAt + (Object.keys(f.chunks).length ? IDLE_UPLOAD : FIRST_CHUNK)) : endsAt(f);
const finished = (f: StoredFile): boolean => f.state === 'expired' || f.state === 'canceled';
const soonest = (transfers: readonly StoredFile[]): number | undefined => transfers.length ? Math.min(...transfers.map(goneAt)) : undefined;
export interface FileObjectWrite { transferId: string; index: number; value: WireObject; }
export interface FileLedger { _id: string; revision: number; transfers: StoredFile[]; }
export interface FileLedgerPersistence { read(account: string): Promise<FileLedger | undefined>; locate(id: string): Promise<FileLedger | undefined>; replace(before: FileLedger | undefined, after: FileLedger, object?: FileObjectWrite): Promise<boolean>; object(account: string, transferId: string, index: number): Promise<WireObject | undefined>; accounts(): AsyncIterable<string>; }
/** K3-209 D (ADR 0011): the separate files cluster beside the main store. Without it the service is exactly the main store. */
export interface FilesStore {
    persistence: FileLedgerPersistence & { deleteOrphanChunks(): Promise<number> };
    /** True: new files go to the files cluster. False: it only serves the files it already has. */
    creates: boolean;
    /** Senders may keep a file 3 or 7 days instead of 1. */
    retentionChoice: boolean;
    accountCreatedAt(account: string): Promise<number | undefined>;
    cap: { reserve(bytes: number, young: boolean, transferId: string): Promise<{ commit(): void; release(): void }>; freed(transferId: string): void; checkSize(): Promise<void> };
    orphansDeleted(count: number): void;
}
export interface CreateFileInput { version: 2; binding: FileBinding; fileSize: number; retentionDays?: unknown; }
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
/** Keeps the ledger bounded. First to go are records no recipient waits for: uploads never finished, then files released after a save. */
const pruneFinished = (ledger: FileLedger): void => {
    const rank = (f: StoredFile): number => f.activeAt !== undefined ? 0 : f.releasedAt !== undefined ? 1 : 2;
    const done = ledger.transfers.filter(finished).sort((a, b) => rank(a) - rank(b) || a.expiresAt - b.expiresAt);
    const drop = new Set(done.slice(0, Math.max(0, done.length - SPLIT_LIMITS.MAX_FINISHED_RECORDS)));
    if (drop.size) ledger.transfers = ledger.transfers.filter(f => !drop.has(f));
};
/** Each account is ONE bounded Mongo document: quota reservation, state and bytes commit together, even without replica-set transactions. */
export class FileLedgerService {
    constructor(private readonly persistence: FileLedgerPersistence, private readonly identity: (conversation: string, participant: string) => Promise<string | undefined>, private readonly now: () => number = Date.now, private readonly files?: FilesStore) {}
    private expire(ledger: FileLedger): void {
        for (const f of ledger.transfers) if (goneAt(f) <= this.now()) { f.state = 'expired'; f.reserved = 0; f.chunks = {}; delete f.manifest; }
        ledger.transfers = ledger.transfers.filter(f => f.expiresAt + L.TRANSFER_EXPIRY > this.now());
    }
    private async atomic<T>(store: FileLedgerPersistence, account: string, change: (value: FileLedger) => T | Promise<T>, object?: FileObjectWrite, beforeCommit?: () => Promise<void>): Promise<T> {
        for (let n = 0; n < 12; n++) {
            const before = await store.read(account);
            const after: FileLedger = before ? structuredClone(before) : { _id: account, revision: 0, transfers: [] };
            this.expire(after); const result = await change(after); after.revision++;
            await beforeCommit?.();
            if (await store.replace(before, after, object)) return result;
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
    /** The sender's files still held by the main store while it drains (K3-209 D): read only, so not atomic with the create. */
    private async draining(account: string): Promise<StoredFile[]> {
        const ledger = await this.persistence.read(account); if (!ledger) return [];
        const snapshot = structuredClone(ledger); this.expire(snapshot); return snapshot.transfers.filter(f => f.reserved > 0);
    }
    /** An account whose start is unknown gets the smaller quota. */
    /** Two ages: `fresh` accounts have the small quota, `young` ones share the smaller pool. An unknown age is both. */
    private async ageOf(files: FilesStore, account: string): Promise<{ fresh: boolean; young: boolean }> {
        const createdAt = await files.accountCreatedAt(account); const age = createdAt === undefined ? 0 : this.now() - createdAt;
        return { fresh: age < SPLIT_LIMITS.NEW_ACCOUNT_AGE, young: age < SPLIT_LIMITS.YOUNG_ACCOUNT_AGE };
    }
    async create(auth: AuthenticatedContext, input: CreateFileInput): Promise<FileStatus> {
        await this.trusted(auth, 'attachment:create');
        const account = auth.accountIdentityReference!; const split = this.files?.creates ? this.files : undefined;
        const chosen = !!this.files && !!input && typeof input === 'object' && 'retentionDays' in input;
        try { exact(input, ['version', 'binding', 'fileSize', ...(chosen ? ['retentionDays'] : [])]); exact(input.binding, ['conversationId', 'senderParticipantId', 'recipientParticipantId', 'senderIdentityReference', 'recipientIdentityReference']); } catch { throw new FileError('limits'); }
        const context = { ...input.binding, transferId: randomUUID(), fileSize: input.fileSize, chunkSize: L.MAX_CHUNK_SIZE, chunkCount: Math.ceil(input.fileSize / L.MAX_CHUNK_SIZE) };
        if (input.version !== 2) throw new FileError('limits');
        const days = chosen ? input.retentionDays : 1;
        // The main store keeps 1 day only: it has to run empty within two days of the switch.
        if (!RETENTION_DAYS.includes(days) || (days !== 1 && !split?.retentionChoice)) throw new FileError('limits');
        try { if (split) { encodeAttachmentContext('manifest', context); if (!splitGeometryAllowed(context)) throw new Error('File exceeds limits.'); } else validateFileContext(context); } catch { throw new FileError('limits'); }
        if (context.conversationId !== auth.conversationId || context.senderParticipantId !== auth.participantId || context.senderIdentityReference !== auth.identityReference || await this.identity(context.conversationId, context.recipientParticipantId) !== context.recipientIdentityReference) deny();
        const limits = split ? SPLIT_LIMITS : L;
        const reserved = (split ? splitReservationBytes : reservationBytes)(context.fileSize, context.chunkCount);
        const elsewhere = split ? await this.draining(account) : []; const { fresh, young } = split ? await this.ageOf(split, account) : { fresh: false, young: false };
        let hold: { commit(): void; release(): void } | undefined;
        let replaced: string | undefined;
        const fits = (ledger: FileLedger): void => {
            const held = [...elsewhere, ...ledger.transfers]; const stored = held.reduce((s, f) => s + f.reserved, 0);
            const active = ledger.transfers.filter(f => f.state === 'incomplete');
            if (split) {
                const live = ledger.transfers.filter(f => !finished(f));
                if (live.length >= limits.MAX_RECORDS) throw new FileError('quota', soonest(live));
                if (active.length >= limits.MAX_ACTIVE_TRANSFERS) throw new FileError('quota', soonest(active));
                const over = active.reduce((s, f) => s + f.reserved, 0) + reserved - limits.MAX_INCOMPLETE_BYTES_PER_USER;
                if (over > 0) throw new FileError('quota', storedSpaceFreesAt(active, over));
            } else if (ledger.transfers.length >= limits.MAX_RECORDS || active.length >= limits.MAX_ACTIVE_TRANSFERS || active.reduce((s, f) => s + f.reserved, 0) + reserved > limits.MAX_INCOMPLETE_BYTES_PER_USER) throw new FileError('quota');
            const quota = fresh ? SPLIT_LIMITS.NEW_ACCOUNT_STORED_BYTES : limits.MAX_STORED_BYTES_PER_USER;
            if (stored + reserved > quota) throw new FileError('quota', storedSpaceFreesAt(held, stored + reserved - quota));
        };
        const result = await this.atomic(split ? split.persistence : this.persistence, account, async ledger => {
            replaced = undefined;
            try { fits(ledger); } catch (e) {
                // A sender whose create answer was lost tries again: the untouched first upload of the same file makes room.
                // Clients send the manifest right after the answer, so an upload under way is never taken for one.
                const lost = split && ledger.transfers.find(f => f.state === 'incomplete' && !f.manifest && !Object.keys(f.chunks).length && f.retentionDays === days && f.context.fileSize === context.fileSize && f.context.conversationId === context.conversationId && f.context.recipientParticipantId === context.recipientParticipantId);
                if (!lost) throw e;
                lost.state = 'canceled'; lost.reserved = 0; fits(ledger); replaced = lost.context.transferId;
            }
            // Once per create, whatever the number of compare-and-swap retries.
            if (split) hold ??= await split.cap.reserve(reserved, young, context.transferId);
            const createdAt = this.now(); const f: StoredFile = { version: 2, context, createdAt, expiresAt: createdAt + (days as number) * DAY_MS, state: 'incomplete', indices: [], reserved, chunks: {}, ...(split ? { retentionDays: days as number, activeAt: createdAt, ...(young ? { young } : {}) } : {}) };
            if (split) pruneFinished(ledger);
            ledger.transfers.push(f); return view(f);
        }, undefined, () => this.revalidate(auth)).catch((e: unknown) => {
            // After a storage failure the commit may still have happened: the next refresh of the cap decides.
            if (e instanceof FileError && e.category === 'storage') hold?.commit(); else hold?.release();
            throw e;
        });
        hold?.commit(); if (replaced) split!.cap.freed(replaced);
        await this.revalidate(auth);
        return result;
    }
    /**
     * A transfer lives in exactly one store; the files cluster is asked first (K3-209 D). While that is unavailable, a
     * transfer the main store holds still works there. Any other id stays 'storage': it may live on the files cluster.
     */
    private async find(id: string): Promise<{ store: FileLedgerPersistence; ledger: FileLedger } | undefined> {
        let outage: unknown;
        if (this.files) {
            const store = this.files.persistence;
            try { const ledger = await store.locate(id); if (ledger) return { store, ledger }; } catch (e) { if (!(e instanceof FileError) || e.category !== 'storage') throw e; outage = e; }
        }
        const ledger = await this.persistence.locate(id); if (ledger) return { store: this.persistence, ledger };
        if (outage) throw outage;
        return undefined;
    }
    private async access<T>(auth: AuthenticatedContext, id: string, permission: 'attachment:read' | 'attachment:write' | 'attachment:delete', action: (f: StoredFile, account: string, store: FileLedgerPersistence) => T | Promise<T>, object?: FileObjectWrite, refreshReadResult = false): Promise<T> {
        await this.trusted(auth, permission);
        if (!/^[0-9a-f-]{36}$/.test(id)) deny();
        const found = await this.find(id); if (!found) deny();
        const { store, ledger } = found;
        if (permission === 'attachment:read') {
            // A download must not depend on a majority-journal write or contend with
            // uploading chunks. Expiry is projected exactly as for a mutation; only
            // mutations/background cleanup reclaim storage. Never mutate the snapshot.
            const snapshot = structuredClone(ledger); this.expire(snapshot);
            const f = snapshot.transfers.find(t => t.context.transferId === id); if (!f) deny();
            this.authorize(auth, f, false);
            const result = await action(f, ledger._id, store);
            // Replace the removed CAS serialization point with a read-only fence.
            // A cancel/expiry committed while ciphertext was fetched must win;
            // unrelated ledger mutations must not fail an authorized download.
            const latest = await store.read(ledger._id); if (!latest) deny();
            const checked = structuredClone(latest); this.expire(checked);
            const current = checked.transfers.find(t => t.context.transferId === id); if (!current) deny();
            this.authorize(auth, current, false);
            await this.revalidate(auth);
            // The trust lookup is asynchronous: project time expiry again before release.
            this.expire(checked);
            if (!checked.transfers.includes(current)) deny();
            // Status includes mutable chunk/manifest progress, not just state.
            // Project it from the final authorized snapshot without refetching ciphertext.
            return !refreshReadResult && current.state === f.state ? result : action(current, ledger._id, store);
        }
        const checkWriteExpiry = (): void => {
            const f = ledger.transfers.find(t => t.context.transferId === id);
            if (permission === 'attachment:write' && f) this.live(f, endsAt);
        };
        // The upload deadline moves with every new chunk, so it is taken from the ledger this commit is based on.
        let deadline = Infinity, ended = false;
        // K3-209: a delete may also come from the bound recipient (release after download); cancel() narrows it by role.
        const result = await this.atomic(store, ledger._id, async current => { const f = current.transfers.find(t => t.context.transferId === id); if (!f) deny(); this.authorize(auth, f, permission !== 'attachment:delete'); deadline = goneAt(f); const done = await action(f, ledger._id, store); ended = f.reserved === 0; return done; }, object, async () => { await this.revalidate(auth); checkWriteExpiry(); if (permission === 'attachment:write' && deadline <= this.now()) throw new FileError('expired'); });
        if (ended) this.files?.cap.freed(id);
        await this.revalidate(auth);
        checkWriteExpiry();
        return result;
    }
    private live(f: StoredFile, end = goneAt): void { if (f.state === 'expired' || end(f) <= this.now()) throw new FileError('expired'); if (f.state === 'canceled') throw new FileError('canceled'); }
    status(auth: AuthenticatedContext, id: string): Promise<FileStatus> { return this.access(auth, id, 'attachment:read', f => { const result = view(f); if (auth.participantId !== f.context.senderParticipantId && f.state !== 'available') delete result.manifest; return result; }, undefined, true); }
    put(auth: AuthenticatedContext, id: string, index: 'manifest' | number, object: WireObject): Promise<FileStatus> {
        return this.access(auth, id, 'attachment:write', async (f, account, store) => {
            this.live(f);
            const max = index === 'manifest' ? L.MAX_METADATA_SIZE : Math.min(f.context.chunkSize, f.context.fileSize - index * f.context.chunkSize) + 16;
            if (index !== 'manifest' && (!Number.isInteger(index) || index < 0 || index >= f.context.chunkCount)) throw new FileError('limits');
            let size: number; try { size = sealed(object, max).ciphertext.length; } catch { throw new FileError('limits'); }
            if (index !== 'manifest' && size !== max) throw new FileError('limits');
            const existing = index === 'manifest' ? f.manifest : f.chunks[String(index)] ? await store.object(account, id, index) : undefined;
            if (existing) { if (existing.nonce !== object.nonce || existing.ciphertext !== object.ciphertext) throw new FileError('conflict'); return view(f); }
            if (f.state !== 'incomplete') throw new FileError('conflict');
            // A repeated nonce for distinct objects is never accepted, including manifest/chunk overlap.
            if ([...(f.manifest ? [f.manifest] : []), ...Object.values(f.chunks)].some(v => v.nonce === object.nonce)) throw new FileError('conflict');
            if (index === 'manifest') { f.manifest = { ...object }; return view(f); }
            if (store !== this.persistence) await this.files!.cap.checkSize();
            f.chunks[String(index)] = { nonce: object.nonce, bytes: size }; if (f.activeAt !== undefined) f.activeAt = this.now(); return view(f);
        }, index === 'manifest' ? undefined : { transferId: id, index, value: object });
    }
    complete(auth: AuthenticatedContext, id: string): Promise<FileStatus> { return this.access(auth, id, 'attachment:write', f => { this.live(f); if (!f.manifest || Object.keys(f.chunks).length !== f.context.chunkCount || Array.from({ length: f.context.chunkCount }, (_, i) => f.chunks[String(i)]).some(v => !v)) throw new FileError('incomplete'); f.state = 'available'; delete f.activeAt; return view(f); }); }
    chunk(auth: AuthenticatedContext, id: string, index: number): Promise<WireObject> { return this.access(auth, id, 'attachment:read', async (f, account, store) => { this.live(f); if (auth.participantId !== f.context.recipientParticipantId) deny(); if (f.state !== 'available') throw new FileError('incomplete'); if (!Number.isInteger(index) || index < 0 || index >= f.context.chunkCount || !f.chunks[String(index)]) throw new FileError('limits'); const object = await store.object(account, id, index); if (!object || (store !== this.persistence && object.nonce !== f.chunks[String(index)].nonce)) throw new FileError('storage'); return object; }); }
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
    /** False when a commit would change nothing. */
    private async due(store: FileLedgerPersistence, account: string): Promise<boolean> {
        const ledger = await store.read(account); if (!ledger) return false;
        const after = structuredClone(ledger); this.expire(after); return JSON.stringify(ledger) !== JSON.stringify(after);
    }
    private async clean(store: FileLedgerPersistence): Promise<void> { for await (const account of store.accounts()) if (store === this.persistence || await this.due(store, account)) await this.atomic(store, account, () => undefined); }
    async cleanup(): Promise<void> {
        // One store that is down must not stop the cleanup of the other.
        try { await this.clean(this.persistence); } finally { if (this.files) { await this.clean(this.files.persistence); const orphans = await this.files.persistence.deleteOrphanChunks(); if (orphans) this.files.orphansDeleted(orphans); } }
    }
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
