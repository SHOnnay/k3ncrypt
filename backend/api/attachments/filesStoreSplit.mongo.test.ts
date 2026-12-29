/** K3-209 D: the production file router on real Mongo, main and files database apart. Loopback only, never Atlas. */
import { randomBytes, randomUUID } from 'crypto';
import express from 'express';
import { MongoClient, type Db } from 'mongodb';
import db from '../../db';
import { applyMigrations } from '../../db/migrations';
import { disconnectFilesDb, getFilesDatabase, migrateFilesDb } from '../../db/filesDb';
import { DAY_MS } from '../../db/retention';
import { FileLedgerService, MongoFileLedgerPersistence, type FileLedger } from '../../attachments/fileLedger';
import { createProductionFileRouter } from './files';
const request = require('supertest');
const uri = process.env.K3NCRYPT_FILE_READ_MONGO_URI;
const suite = uri?.startsWith('mongodb://127.0.0.1:') ? describe : describe.skip;
jest.mock('../../security/routingOwnership', () => ({ ...jest.requireActual('../../security/routingOwnership'), durableRoutingEnabled: () => true, currentRoutingIdentity: jest.fn() }));
jest.mock('./production', () => ({ authenticateAttachment: jest.fn() }));
const MiB = 1024 * 1024, alice = randomUUID(), bob = randomUUID(), room = randomUUID();
const fp = (c: string): string => 'K3 ' + Array(10).fill(c.repeat(4)).join(' ') + ' ' + c.repeat(3);
const identity = (participant: string) => participant === alice ? fp('A') : fp('B');
const binding = { conversationId: room, senderParticipantId: alice, recipientParticipantId: bob, senderIdentityReference: fp('A'), recipientIdentityReference: fp('B') };
const context = (who: string) => ({ sessionId: who, participantId: who, conversationId: room, requestId: randomUUID(), identityReference: identity(who), accountIdentityReference: who === alice ? 'account-a' : 'account-b', createdAt: 1, expiresAt: Number.MAX_SAFE_INTEGER, permissions: ['attachment:create', 'attachment:read', 'attachment:write', 'attachment:delete'] as const, deviceTrust: { assertTrusted: async () => undefined } });

suite('production file router with K3NCRYPT_FILES_STORE=split', () => {
  let client: MongoClient, main: Db, files: Db; const app = express(); const name = `k3n_209d_split_${randomUUID().slice(0, 8)}`;
  const variables = { K3NCRYPT_FILES_MONGO_URI: uri!, K3NCRYPT_FILES_MONGO_DB_NAME: `${name}_files`, K3NCRYPT_FILES_STORE: 'split', K3NCRYPT_FILES_RETENTION_CHOICE: 'on' };
  beforeAll(async () => {
    Object.assign(process.env, variables);
    client = await new MongoClient(uri!).connect(); main = client.db(name); await applyMigrations(main); await expect(migrateFilesDb()).resolves.toBe(true); files = getFilesDatabase()!;
    jest.spyOn(db, 'getDatabase').mockReturnValue(main);
    require('../../security/routingOwnership').currentRoutingIdentity.mockImplementation(async (_room: string, participant: string) => identity(participant));
    require('./production').authenticateAttachment.mockImplementation(async (req: express.Request) => context(req.get('X-Test-Who') === 'bob' ? bob : alice));
    app.use(express.json({ limit: '64kb' })); app.use('/files', createProductionFileRouter());
    await main.collection('device_lifecycle').insertMany([{ accountIdentityReference: 'account-a', deviceId: 'second', createdAt: Date.now() }, { accountIdentityReference: 'account-a', deviceId: 'first', createdAt: Date.now() - 6 * DAY_MS }]);
  });
  afterAll(async () => { jest.restoreAllMocks(); await main?.dropDatabase(); await files?.dropDatabase(); await disconnectFilesDb(); await client?.close(); for (const key of Object.keys(variables)) delete process.env[key]; });
  const call = (method: 'get' | 'post' | 'put' | 'delete', path: string, who = 'alice') => request(app)[method]('/files' + path).set('X-K3ncrypt-File-Version', '2').set('X-Test-Who', who);
  const create = (fileSize: number, extra = {}) => call('post', '/create').send({ version: 2, binding, fileSize, ...extra });

  test('a 7-day file of two chunks goes to the files database only, downloads byte for byte, and its chunks go on cancel', async () => {
    const size = 256 * 1024 + 5; const created = await create(size, { retentionDays: 7 }); expect(created.status).toBe(200);
    const id = created.body.context.transferId; expect(created.body.expiresAt - created.body.createdAt).toBe(7 * DAY_MS);
    await call('put', `/${id}/manifest`).send({ nonce: randomBytes(12).toString('base64url'), ciphertext: randomBytes(80).toString('base64url') }).expect(200);
    const sealed = [256 * 1024 + 16, 21].map(length => ({ nonce: randomBytes(12).toString('base64url'), bytes: randomBytes(length) }));
    for (const [index, chunk] of sealed.entries()) await call('put', `/${id}/chunks/${index}`).set('Content-Type', 'application/octet-stream').set('X-K3ncrypt-File-Nonce', chunk.nonce).send(chunk.bytes).expect(200);
    await call('post', `/${id}/complete`).send({}).expect(200);
    for (const [index, chunk] of sealed.entries()) expect((await call('get', `/${id}/chunks/${index}`, 'bob')).body).toEqual({ nonce: chunk.nonce, ciphertext: chunk.bytes.toString('base64url') });
    expect(await main.collection('file_ledgers_v2').countDocuments()).toBe(0); expect(await files.collection('file_chunks_v3').countDocuments({ transferId: id })).toBe(2);
    await call('delete', `/${id}`).expect(200); expect(await files.collection('file_chunks_v3').countDocuments()).toBe(0);
  });
  test('a transfer still in the main store is served and canceled there, and counts against the new quota', async () => {
    const old = new FileLedgerService(new MongoFileLedgerPersistence(main), async (_c, p) => identity(p));
    const id = (await old.create(context(alice), { version: 2, binding, fileSize: 8 * MiB })).context.transferId;
    expect((await call('get', `/${id}`, 'bob')).body).toMatchObject({ state: 'incomplete' });
    // Oldest device 6 days old: 25 MiB in all, of which the old transfer holds about 10.7 MiB.
    const refused = await create(15 * MiB); expect(refused.status).toBe(429); expect(refused.body).toEqual({ failure: 'quota', retryAt: expect.any(Number) });
    await main.collection('device_lifecycle').updateOne({ deviceId: 'first' }, { $set: { createdAt: Date.now() - 7 * DAY_MS } });
    const accepted = await create(15 * MiB); expect(accepted.status).toBe(200);
    await call('delete', `/${id}`).expect(200);
    expect((await main.collection<FileLedger>('file_ledgers_v2').findOne({ _id: 'account-a' }))!.transfers[0]).toMatchObject({ state: 'canceled', reserved: 0 });
    expect((await files.collection<FileLedger>('file_ledgers_v3').findOne({ _id: 'account-a' }))!.transfers.map(f => f.state)).toEqual(['canceled', 'incomplete']);
  });
});
