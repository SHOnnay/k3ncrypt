/** K3-209 D: with the files cluster unreachable, file calls answer 503 and the relay stays ready for messages. */
import { randomUUID } from 'crypto';
import express from 'express';
import db from '../../db';
import { disconnectFilesDb } from '../../db/filesDb';
import { markRelayReady, readinessStatus } from '../../operations/status';
import { metricsSnapshot } from '../../operations/metrics';
import { createProductionFileRouter } from './files';
const request = require('supertest');
const alice = randomUUID(), bob = randomUUID(), room = randomUUID();
const fp = (c: string): string => 'K3 ' + Array(10).fill(c.repeat(4)).join(' ') + ' ' + c.repeat(3);
jest.mock('../../security/routingOwnership', () => ({ ...jest.requireActual('../../security/routingOwnership'), durableRoutingEnabled: () => true, currentRoutingIdentity: jest.fn() }));
jest.mock('./production', () => ({ authenticateAttachment: jest.fn() }));

test('files cluster down: create and read answer 503 storage, readiness stays ready, the failure is counted', async () => {
  Object.assign(process.env, { K3NCRYPT_FILES_MONGO_URI: 'mongodb://127.0.0.1:1', K3NCRYPT_FILES_MONGO_DB_NAME: 'k3n_files', K3NCRYPT_FILES_STORE: 'split' });
  const empty = { findOne: async () => null, find: () => (async function* () { /* no ledgers */ })(), estimatedDocumentCount: async () => 0 };
  jest.spyOn(db, 'getDatabase').mockReturnValue({ collection: () => empty } as never);
  jest.spyOn(db, 'ping').mockResolvedValue(undefined); jest.spyOn(db, 'persistentStorageReady').mockReturnValue(true); jest.spyOn(db, 'requiredIndexesReady').mockResolvedValue(true);
  require('../../security/routingOwnership').currentRoutingIdentity.mockImplementation(async (_room: string, participant: string) => participant === alice ? fp('A') : fp('B'));
  require('./production').authenticateAttachment.mockResolvedValue({ sessionId: 's', participantId: alice, conversationId: room, requestId: randomUUID(), identityReference: fp('A'), accountIdentityReference: 'account-a', createdAt: 1, expiresAt: Number.MAX_SAFE_INTEGER, permissions: ['attachment:create', 'attachment:read'], deviceTrust: { assertTrusted: async () => undefined } });
  for (const relay of ['messaging', 'sync', 'private-network'] as const) markRelayReady(relay);
  const app = express(); app.use(express.json()); app.use('/files', createProductionFileRouter());
  try {
    const binding = { conversationId: room, senderParticipantId: alice, recipientParticipantId: bob, senderIdentityReference: fp('A'), recipientIdentityReference: fp('B') };
    const calls = [request(app).post('/files/create').set('X-K3ncrypt-File-Version', '2').send({ version: 2, binding, fileSize: 1 }), request(app).get('/files/' + randomUUID()).set('X-K3ncrypt-File-Version', '2')].map(call => Promise.resolve(call));
    await expect(readinessStatus()).resolves.toMatchObject({ status: 'ready' });
    for (const answer of await Promise.all(calls)) { expect(answer.status).toBe(503); expect(answer.body).toEqual({ failure: 'storage' }); }
    await expect(readinessStatus()).resolves.toMatchObject({ status: 'ready' });
    expect(((await metricsSnapshot()).events as Record<string, number>).files_store_unavailable).toBeGreaterThanOrEqual(2);
  } finally { for (const name of ['K3NCRYPT_FILES_MONGO_URI', 'K3NCRYPT_FILES_MONGO_DB_NAME', 'K3NCRYPT_FILES_STORE']) delete process.env[name]; await disconnectFilesDb(); jest.restoreAllMocks(); }
}, 20_000);
