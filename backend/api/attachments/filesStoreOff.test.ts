/**
 * K3-209 D: with no files-cluster environment variable set, the relay must behave exactly as it did at cc83c09.
 * The snapshot was recorded on cc83c09 itself, before any K3-209 D code existed: every HTTP answer and every database
 * call (collection, filter, update, options) of the production file router. Do not update it for K3-209 D work.
 */
import { randomUUID } from 'crypto';
import express from 'express';
import db from '../../db';
import { metricsSnapshot } from '../../operations/metrics';
const request = require('supertest');

const alice = randomUUID(), bob = randomUUID(), room = randomUUID();
const fp = (c: string): string => 'K3 ' + Array(10).fill(c.repeat(4)).join(' ') + ' ' + c.repeat(3);
jest.mock('../../security/routingOwnership', () => ({ ...jest.requireActual('../../security/routingOwnership'), durableRoutingEnabled: () => true, currentRoutingIdentity: jest.fn() }));
jest.mock('./production', () => ({ authenticateAttachment: jest.fn() }));

type Document = Record<string, any>;
/** Just enough of the driver for the v2 ledger; it records what it is asked before answering. */
const recordingDatabase = (trace: unknown[]) => {
  const stored = new Map<string, Map<string, Document>>();
  const collection = (name: string) => {
    if (!stored.has(name)) stored.set(name, new Map());
    const rows = stored.get(name)!;
    const log = (operation: string, ...args: unknown[]) => { trace.push({ [`${name}.${operation}`]: structuredClone(args) }); };
    const at = (row: Document, path: string, value?: unknown, remove = false): void => {
      const keys = path.split('.'); const last = keys.pop()!; let node = row;
      for (const key of keys) node = node[key] ??= {};
      if (remove) delete node[last]; else node[last] = value;
    };
    return {
      findOne: async (filter: Document, options: unknown) => { log('findOne', filter, options); const id = filter['transfers.context.transferId']; const row = id ? [...rows.values()].find(r => r.transfers.some((f: Document) => f.context.transferId === id)) : rows.get(filter._id); return row ? structuredClone(row) : null; },
      insertOne: async (row: Document, options: unknown) => { log('insertOne', row, options); rows.set(row._id, structuredClone(row)); },
      updateOne: async (filter: Document, update: Document, options: unknown) => {
        log('updateOne', filter, update, options); const row = rows.get(filter._id);
        if (!row || row.revision !== filter.revision) return { modifiedCount: 0 };
        for (const [path, value] of Object.entries(update.$set ?? {})) at(row, path, structuredClone(value));
        for (const path of Object.keys(update.$unset ?? {})) at(row, path, undefined, true);
        return { modifiedCount: 1 };
      },
      find: (filter: Document, options: unknown) => { log('find', filter, options); return (async function* () { for (const _id of [...rows.keys()]) yield { _id }; })(); },
      estimatedDocumentCount: async () => 0,
    };
  };
  return { collection, command: async (command: unknown) => { trace.push({ command }); return {}; } };
};

test('no files variables: HTTP answers, database calls and metrics are those of cc83c09', async () => {
  for (const name of Object.keys(process.env)) if (name.startsWith('K3NCRYPT_FILES_')) delete process.env[name];
  const mongodb = require('mongodb'); const clients = jest.spyOn(mongodb, 'MongoClient');
  const trace: unknown[] = []; const seen = new Map<string, string>();
  const clean = (value: unknown): unknown => JSON.parse(JSON.stringify(value).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, id => { if (!seen.has(id)) seen.set(id, `id-${seen.size + 1}`); return seen.get(id)!; }));
  let now = Date.UTC(2026, 11, 1); jest.spyOn(Date, 'now').mockImplementation(() => now);
  const ticks: Array<() => void> = []; const interval = global.setInterval;
  jest.spyOn(global, 'setInterval').mockImplementation(((run: () => void, ms: number) => { if (ms === 60_000) { ticks.push(run); return { unref: () => undefined }; } return interval(run, ms); }) as typeof setInterval);
  const database = recordingDatabase(trace);
  jest.spyOn(db, 'getDatabase').mockReturnValue(database as never);
  const identities = new Map<string, string>([[alice, fp('A')], [bob, fp('B')]]);
  require('../../security/routingOwnership').currentRoutingIdentity.mockImplementation(async (_room: string, participant: string) => identities.get(participant));
  require('./production').authenticateAttachment.mockImplementation(async (req: express.Request) => { const who = req.get('X-Test-Who') === 'bob' ? bob : alice; return { sessionId: who, participantId: who, conversationId: room, requestId: randomUUID(), identityReference: identities.get(who), accountIdentityReference: who === alice ? 'account-a' : 'account-b', createdAt: 1, expiresAt: Number.MAX_SAFE_INTEGER, permissions: ['attachment:create', 'attachment:read', 'attachment:write', 'attachment:delete'], deviceTrust: { assertTrusted: async () => undefined } }; });
  const { createProductionFileRouter } = require('./files');
  const app = express(); app.use(express.json({ limit: '64kb' })); app.use('/files', createProductionFileRouter());
  const call = async (method: 'get' | 'post' | 'put' | 'delete', path: string, body?: unknown, who = 'alice', nonce?: string) => {
    let pending = request(app)[method]('/files' + path).set('X-K3ncrypt-File-Version', '2').set('X-Test-Who', who);
    if (nonce) pending = pending.set('X-K3ncrypt-File-Nonce', nonce).set('Content-Type', 'application/octet-stream');
    const answer = await (body === undefined ? pending : pending.send(body));
    trace.push({ [`${who} ${method} ${path}`]: { status: answer.status, body: answer.body } });
    return answer.body;
  };
  const binding = { conversationId: room, senderParticipantId: alice, recipientParticipantId: bob, senderIdentityReference: fp('A'), recipientIdentityReference: fp('B') };
  const create = (fileSize: number, extra = {}) => call('post', '/create', { version: 2, binding, fileSize, ...extra });
  const nonce = (n: number) => Buffer.alloc(12, n).toString('base64url');
  const idle = () => new Promise(resolve => setImmediate(resolve));

  await create(0); await create(8 * 1024 * 1024 + 1);
  for (const retentionDays of [1, 3, 7, 2]) await create(1, { retentionDays });
  const id = (await create(1)).context.transferId;
  await call('put', `/${id}/manifest`, { nonce: nonce(1), ciphertext: Buffer.alloc(80, 1).toString('base64url') });
  await call('put', `/${id}/chunks/0`, Buffer.alloc(17, 2), 'alice', nonce(2));
  await call('put', `/${id}/chunks/0`, Buffer.alloc(17, 2), 'alice', nonce(2));
  await call('put', `/${id}/chunks/0`, Buffer.alloc(17, 3), 'alice', nonce(3));
  await call('post', `/${id}/complete`, {});
  await call('get', `/${id}`, undefined, 'bob'); await call('get', `/${id}/chunks/0`, undefined, 'bob'); await call('get', `/${id}/chunks/0`);
  const large = (await create(8 * 1024 * 1024)).context.transferId;
  await create(4 * 1024 * 1024);
  await call('delete', `/${large}`);
  await call('delete', `/${id}`, undefined, 'bob');
  now += 10 * 60_000; await call('get', `/${id}/chunks/0`, undefined, 'bob');
  ticks.forEach(run => run()); await idle(); await idle();
  now += 48 * 60 * 60_000; ticks.forEach(run => run()); await idle(); await idle();
  await call('get', `/${randomUUID()}`, undefined, 'bob');

  expect(ticks).toHaveLength(1);
  expect(clients).not.toHaveBeenCalled();
  expect(clean(trace)).toMatchSnapshot('trace');
  const { uptimeSeconds: _uptime, ...metrics } = await metricsSnapshot();
  expect({ events: metrics.events, storage: metrics.storage }).toMatchSnapshot('metrics');
});
