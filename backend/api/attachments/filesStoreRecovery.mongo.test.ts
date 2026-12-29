/** K3-209 D: a real connection loss to the files cluster and its return, through a loopback proxy. Never Atlas. */
import { randomUUID } from 'crypto';
import express from 'express';
import { MongoClient, type Db } from 'mongodb';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'net';
import db from '../../db';
import { applyMigrations } from '../../db/migrations';
import { disconnectFilesDb, migrateFilesDb } from '../../db/filesDb';
import { FileLedgerService, MongoFileLedgerPersistence } from '../../attachments/fileLedger';
import { createProductionFileRouter } from './files';
const request = require('supertest');
const uri = process.env.K3NCRYPT_FILE_READ_MONGO_URI;
const suite = uri?.startsWith('mongodb://127.0.0.1:') ? describe : describe.skip;
jest.mock('../../security/routingOwnership', () => ({ ...jest.requireActual('../../security/routingOwnership'), durableRoutingEnabled: () => true, currentRoutingIdentity: jest.fn() }));
jest.mock('./production', () => ({ authenticateAttachment: jest.fn() }));
const alice = randomUUID(), bob = randomUUID(), room = randomUUID();
const fp = (c: string): string => 'K3 ' + Array(10).fill(c.repeat(4)).join(' ') + ' ' + c.repeat(3);
const identity = async (_room: string, participant: string) => participant === alice ? fp('A') : fp('B');
const binding = { conversationId: room, senderParticipantId: alice, recipientParticipantId: bob, senderIdentityReference: fp('A'), recipientIdentityReference: fp('B') };
const context = () => ({ sessionId: 's', participantId: alice, conversationId: room, requestId: randomUUID(), identityReference: fp('A'), accountIdentityReference: 'account-a', createdAt: 1, expiresAt: Number.MAX_SAFE_INTEGER, permissions: ['attachment:create', 'attachment:read', 'attachment:write', 'attachment:delete'] as const, deviceTrust: { assertTrusted: async () => undefined } });

suite('files cluster connection lost and back', () => {
  const name = `k3n_209d_recovery_${randomUUID().slice(0, 8)}`, sockets = new Set<Socket>(); let client: MongoClient, main: Db, proxy: Server, port = 0; const app = express();
  const open = async () => { const target = Number(new URL(uri!).port); proxy = createServer(socket => { const upstream = connect(target, '127.0.0.1'); for (const s of [socket, upstream]) { sockets.add(s); s.on('error', () => undefined); s.on('close', () => { sockets.delete(s); socket.destroy(); upstream.destroy(); }); } socket.pipe(upstream).pipe(socket); }); await new Promise<void>(resolve => proxy.listen(port, '127.0.0.1', resolve)); port = (proxy.address() as AddressInfo).port; };
  const close = async () => { const closed = new Promise<void>(resolve => proxy.close(() => resolve())); for (const s of sockets) s.destroy(); await closed; };
  beforeAll(async () => {
    await open(); Object.assign(process.env, { K3NCRYPT_FILES_MONGO_URI: `mongodb://127.0.0.1:${port}/?directConnection=true`, K3NCRYPT_FILES_MONGO_DB_NAME: `${name}_files`, K3NCRYPT_FILES_STORE: 'split' });
    client = await new MongoClient(uri!).connect(); main = client.db(name); await applyMigrations(main); await migrateFilesDb();
    jest.spyOn(db, 'getDatabase').mockReturnValue(main); require('../../security/routingOwnership').currentRoutingIdentity.mockImplementation(identity); require('./production').authenticateAttachment.mockImplementation(async () => context());
    app.use(express.json()); app.use('/files', createProductionFileRouter());
  });
  afterAll(async () => { jest.restoreAllMocks(); await disconnectFilesDb(); if (proxy?.listening) await close(); await client?.db(`${name}_files`).dropDatabase(); await main?.dropDatabase(); await client?.close(); for (const key of ['K3NCRYPT_FILES_MONGO_URI', 'K3NCRYPT_FILES_MONGO_DB_NAME', 'K3NCRYPT_FILES_STORE']) delete process.env[key]; });
  const status = (id: string) => request(app).get('/files/' + id).set('X-K3ncrypt-File-Version', '2');

  test('main-store files are served without repeated waits, files-cluster ones answer 503, and all of it works again afterwards', async () => {
    const old = (await new FileLedgerService(new MongoFileLedgerPersistence(main), identity).create(context(), { version: 2, binding, fileSize: 1 })).context.transferId;
    const created = await request(app).post('/files/create').set('X-K3ncrypt-File-Version', '2').send({ version: 2, binding, fileSize: 1 }); expect(created.status).toBe(200); const recent = created.body.context.transferId;
    await close();
    expect((await status(old)).status).toBe(200); // may wait for the one failed attempt
    const started = Date.now(); for (let n = 0; n < 5; n++) expect((await status(old)).status).toBe(200); expect(Date.now() - started).toBeLessThan(1500);
    const missing = await status(recent); expect(missing.status).toBe(503); expect(missing.body).toEqual({ failure: 'storage' });
    await open(); let answer = await status(recent);
    for (const limit = Date.now() + 25_000; answer.status !== 200 && Date.now() < limit; answer = await status(recent)) await new Promise(resolve => setTimeout(resolve, 250));
    expect(answer.status).toBe(200); expect((await status(old)).status).toBe(200);
  }, 60_000);
});
