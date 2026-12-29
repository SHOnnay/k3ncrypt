import { currentRoutingIdentity, durableRoutingEnabled } from '../../security/routingOwnership';
import express, { type Request } from 'express';
import type { Db } from 'mongodb';
import { AttachmentTrustError } from '../../security/attachmentTrust';
import db from '../../db';
import { getFilesDatabase } from '../../db/filesDb';
import { countEvent } from '../../operations/metrics';
import { FILE_LIMITS, b64, type WireObject } from '../../../service/src/files/protocol';
import { FileError, FileLedgerService, MongoFileLedgerPersistence, type CreateFileInput, type FilesStore } from '../../attachments/fileLedger';
import { GlobalFileCap } from '../../attachments/filesCap';
import { MongoChunkStore, MongoLedgerRecords, SplitFileLedgerPersistence } from '../../attachments/filesStore';
import type { AuthenticatedContext } from '../../security/authorizationContext';
import type { DeviceOperation } from '../../security/deviceTrust';
import { authenticateAttachment } from './production';
export const createFileRouter = (authenticate: (req: Request, operation: DeviceOperation) => Promise<AuthenticatedContext | undefined>, service: () => FileLedgerService): express.Router => {
    const router = express.Router();
    const route = (operation: DeviceOperation, run: (auth: AuthenticatedContext, req: Request) => Promise<unknown>): express.RequestHandler => async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            if (req.get('X-K3ncrypt-File-Version') !== '2') return void res.status(400).json({ failure: 'version' });
            const auth = await authenticate(req, operation); if (!auth) return void res.status(403).json({ failure: 'authorization' });
            res.json(await run(auth, req));
        } catch (e) {
            const category = e instanceof FileError ? e.category : e instanceof AttachmentTrustError ? 'authorization' : 'storage';
            // K3-212: a full quota tells the client when the oldest stored files expire, so it can say when space frees.
            const retryAt = category === 'quota' && e instanceof FileError && Number.isSafeInteger(e.retryAt) ? e.retryAt : undefined;
            res.status(category === 'authorization' ? 403 : category === 'quota' ? 429 : category === 'expired' ? 410 : category === 'storage' ? 503 : 409).json({ failure: category, ...(retryAt === undefined ? {} : { retryAt }) });
        }
    };
    router.post('/create', route('attachment:create', (a, r) => service().create(a, r.body as CreateFileInput)));
    router.get('/:id', route('attachment:read', (a, r) => service().status(a, r.params.id)));
    router.put('/:id/manifest', route('attachment:write', (a, r) => service().put(a, r.params.id, 'manifest', r.body as WireObject)));
    router.put('/:id/chunks/:index', express.raw({ type: 'application/octet-stream', limit: FILE_LIMITS.MAX_CHUNK_SIZE + 16 }), route('attachment:write', (a, r) => {
        if (!Buffer.isBuffer(r.body)) throw new FileError('limits');
        return service().put(a, r.params.id, Number(r.params.index), { nonce: r.get('X-K3ncrypt-File-Nonce') ?? '', ciphertext: b64(r.body) });
    }));
    router.get('/:id/chunks/:index', route('attachment:read', (a, r) => service().chunk(a, r.params.id, Number(r.params.index))));
    router.post('/:id/complete', route('attachment:write', (a, r) => service().complete(a, r.params.id)));
    router.delete('/:id', route('attachment:delete', (a, r) => service().cancel(a, r.params.id)));
    return router;
};
/** K3-209 D: undefined unless the files cluster is configured. */
const filesStore = (main: Db): FilesStore | undefined => {
    const creates = process.env.K3NCRYPT_FILES_STORE === 'split';
    const database = getFilesDatabase();
    // Never fall back to the main store when the operator asked for the files cluster.
    if (!database) { if (creates) throw new FileError('storage'); return undefined; }
    const persistence = new SplitFileLedgerPersistence(new MongoLedgerRecords(database), new MongoChunkStore(database), () => countEvent('files_store_unavailable'));
    return {
        persistence, creates, retentionChoice: process.env.K3NCRYPT_FILES_RETENTION_CHOICE === 'on',
        cap: new GlobalFileCap(persistence, () => countEvent('files_global_cap_refused')),
        orphansDeleted: count => countEvent('files_orphan_chunks_deleted', count),
        // An account is as old as its oldest device; createdAt is set by the relay.
        accountCreatedAt: async account => (await main.collection<{ createdAt: number }>('device_lifecycle').findOne({ accountIdentityReference: account }, { projection: { _id: 0, createdAt: 1 }, sort: { createdAt: 1 }, maxTimeMS: 5000 }))?.createdAt,
    };
};
let cached: FileLedgerService | undefined;
const production = (): FileLedgerService => {
    const database = db.getDatabase(); if (!database) throw new FileError('storage');
    if (!cached) {
        cached = new FileLedgerService(new MongoFileLedgerPersistence(database), (conversation, participant) => currentRoutingIdentity(conversation, participant, !durableRoutingEnabled()), Date.now, filesStore(database));
        // No sensitive fields in diagnostics. Persistent state is revisited after every backend restart.
        const timer = setInterval(() => { void cached?.cleanup().catch(() => undefined); }, 60_000); timer.unref();
        void cached.cleanup().catch(() => undefined);
    }
    return cached;
};
export const createProductionFileRouter = (): express.Router => createFileRouter(authenticateAttachment, production);
