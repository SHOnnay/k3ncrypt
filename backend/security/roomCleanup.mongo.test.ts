import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomBytes, randomUUID } from 'crypto';
import request from 'supertest';
import { MongoClient, type Db } from 'mongodb';
import { DAY_MS } from '../db/retention';
import { ownerKey, PUSH_ROUTES, routeKey } from '../push/durableWakeStore';

// K3-802 on a real, disposable loopback Mongo. Never Atlas.
const uri = process.env.K3NCRYPT_RETENTION_MONGO_URI;
const suite = uri?.startsWith('mongodb://127.0.0.1:') ? describe : describe.skip;

suite('clearing rooms nobody can enter any more', () => {
  const name = `k3ncrypt_rooms_${randomUUID().replace(/-/g, '')}`;
  let raw: MongoClient; let database: Db;
  let db: typeof import('../db').default; let app: typeof import('../../app').default; let cleanup: typeof import('./roomCleanup');
  beforeAll(async () => {
    process.env.MONGO_URI = uri; process.env.MONGO_DB_NAME = name; process.env.K3NCRYPT_DEVICE_TRUST_PROOF_SECRET = 'c'.repeat(48); process.env.K3NCRYPT_DURABLE_ROUTING = 'true';
    jest.resetModules();
    db = (await import('../db')).default; await db.connectDb();
    app = (await import('../../app')).default; cleanup = await import('./roomCleanup');
    raw = await new MongoClient(uri!).connect(); database = raw.db(name);
  }, 60_000);
  afterAll(async () => { delete process.env.K3NCRYPT_DURABLE_ROUTING; await database?.dropDatabase(); await raw?.close(); await db?.disconnectDb(); });
  beforeEach(async () => { for (const collection of ['links', 'prekey_bundles', 'offline_messages', PUSH_ROUTES]) await database.collection(collection).deleteMany({}); });

  const owner = (address: string, state = 'active') => ({ address, state, identity: { curve25519: 'c', ed25519: 'e' }, identityReference: `K3 ${address}`, renewalProofHash: 'a'.repeat(64),
    accountIdentityReference: `account-${address}`, deviceId: address, deviceEpoch: 1, verificationKeyReference: 'e', generation: 1, establishedAt: new Date(0) });
  const capability = randomBytes(32).toString('base64url');
  const header = { 'X-K3ncrypt-Control-Capability': capability };
  const room = async (fields: Record<string, unknown>) => {
    const hash = randomUUID();
    await database.collection('links').insertOne({ hash, expired: false, deleted: false, controlCapabilityHash: createHash('sha256').update(capability).digest('hex'), ...fields });
    return hash;
  };
  const publish = (channel: string, address: string) => database.collection('prekey_bundles').insertOne({ channel, address, bundle: { oneTimeKeys: [] }, expiresAt: new Date(Date.now() + DAY_MS) });
  const wake = (channel: string, address: string) => { const now = new Date(); return database.collection(PUSH_ROUTES).insertOne({ _id: ownerKey(`account-${address}`, address), accountIdentityReference: `account-${address}`, deviceId: address,
    deviceIdentityReference: `K3 ${address}`, trustEpoch: 1, revision: randomUUID(), updatedAt: now, expiresAt: new Date(now.getTime() + DAY_MS),
    routes: [{ key: routeKey(channel, address), room: channel, routingAddress: address, identityReference: `K3 ${address}`, verifiedAt: now, validUntil: new Date(now.getTime() + DAY_MS) }] } as never); };
  const read = (hash: string) => database.collection('links').findOne({ hash });
  const old = new Date(Date.now() - 8 * DAY_MS), ages = new Date(Date.now() - 400 * DAY_MS);

  it('clears an invitation nobody accepted, a week after it ended, and keeps the answers clients know', async () => {
    const address = randomUUID();
    const hash = await room({ invitationExpiresAt: old, invitationPublications: 1, routingOwnershipVersion: 1, routingOwners: [owner(address)] });
    await publish(hash, address); await wake(hash, address);
    expect(await cleanup.countRoomCleanup(database)).toMatchObject({ expiredInvitations: 1 });
    expect((await read(hash))!.routingOwners).toHaveLength(1); // the count changes nothing
    expect(await cleanup.runRoomCleanup(database)).toMatchObject({ expiredInvitations: 1 });

    const left = (await read(hash))!;
    expect(left).toMatchObject({ expired: true, deleted: false }); expect(left.routingOwners).toBeUndefined();
    expect(JSON.stringify(left)).not.toContain(address);
    expect(await database.collection('prekey_bundles').countDocuments({ channel: hash })).toBe(0);
    expect(await database.collection(PUSH_ROUTES).countDocuments({ 'routes.room': hash })).toBe(0);
    expect((await request(app).get(`/api/chat-link/status/${hash}`).set(header).expect(404)).body.state).toBe('EXPIRED');
    await request(app).post(`/api/chat-link/${hash}/prekeys`).set(header).send({}).expect(410);
    await request(app).post(`/api/chat-link/${hash}/prekeys`).set({ 'X-K3ncrypt-Control-Capability': randomBytes(32).toString('base64url') }).send({}).expect(400);
    expect(await cleanup.countRoomCleanup(database)).toMatchObject({ expiredInvitations: 0 });
  });

  it('never touches a chat, however long nobody opened it, or anything that may be one', async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    const kept = {
      'a chat unused for more than a year': await room({ invitationExpiresAt: ages, invitationPublications: 2, routingOwnershipVersion: 1, routingOwners: [owner(a), owner(b)] }),
      'an accepted invitation whose second person has not connected yet': await room({ invitationExpiresAt: ages, invitationPublications: 2, routingOwners: [owner(a)] }),
      'a room from before invitations had an end date': await room({ routingOwners: [owner(a)] }),
      'an unclear publication count': await room({ invitationExpiresAt: ages }),
      'two owners with a wrong count': await room({ invitationExpiresAt: ages, invitationPublications: 1, routingOwners: [owner(a), owner(b)] }),
      'an invitation that ended less than a week ago': await room({ invitationExpiresAt: new Date(Date.now() - 6 * DAY_MS), invitationPublications: 1 }),
      'an open invitation': await room({ invitationExpiresAt: new Date(Date.now() + DAY_MS), invitationPublications: 1 }),
    };
    const mail = await room({ invitationExpiresAt: ages, invitationPublications: 1 });
    await database.collection('offline_messages').insertOne({ id: randomUUID(), dedupeKey: randomUUID(), channel: mail, mailbox: a, state: 'active', slot: 0, expiresAt: new Date(Date.now() + DAY_MS) });
    const twoPublications = await room({ invitationExpiresAt: ages, invitationPublications: 1 });
    await publish(twoPublications, a); await publish(twoPublications, b);
    const before = await database.collection('links').find().sort({ _id: 1 }).toArray();
    expect(before).toHaveLength(Object.keys(kept).length + 2);
    expect(await cleanup.countRoomCleanup(database)).toMatchObject({ expiredInvitations: 0 });
    expect(await cleanup.runRoomCleanup(database)).toMatchObject({ expiredInvitations: 0 });
    expect(await database.collection('links').find().sort({ _id: 1 }).toArray()).toEqual(before);
    expect(await database.collection('prekey_bundles').countDocuments()).toBe(2);
  });

  it('clears rooms closed or left by both before this existed, and trims one-sided removals without touching the other person', async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    const removed = (address: string) => ({ ...owner(address, 'revoked'), generation: 2, revokedAt: new Date(1) });
    const closed = await room({ deleted: true, routingOwnershipVersion: 1, routingOwners: [owner(a), owner(b)] });
    const left = await room({ routingOwnershipVersion: 1, routingOwners: [removed(a), removed(b)] });
    const half = await room({ invitationExpiresAt: ages, invitationPublications: 2, routingOwnershipVersion: 1, routingOwners: [owner(a), removed(b)] });
    await publish(closed, a); await publish(half, a);
    const expected = { expiredInvitations: 0, closedRooms: 2, removedContacts: 1 };
    expect(await cleanup.countRoomCleanup(database)).toEqual(expected);
    expect(await cleanup.runRoomCleanup(database)).toEqual(expected);

    for (const hash of [closed, left]) { const row = (await read(hash))!; expect(row).toMatchObject({ deleted: true, routingOwnershipVersion: 1 }); expect(row.routingOwners).toBeUndefined(); }
    const kept = (await read(half))!;
    expect(kept.deleted).toBe(false);
    expect(kept.routingOwners[0]).toEqual(owner(a));
    expect(kept.routingOwners[1]).toEqual({ address: b, state: 'revoked', identity: { curve25519: 'c', ed25519: 'e' }, renewalProofHash: 'a'.repeat(64), accountIdentityReference: `account-${b}`, deviceId: b, revokedAt: new Date(1) });
    expect(await database.collection('prekey_bundles').countDocuments({ channel: half })).toBe(1);
    expect(await cleanup.countRoomCleanup(database)).toEqual({ expiredInvitations: 0, closedRooms: 0, removedContacts: 0 });
  });

  it('stops at its batch size and picks up the rest on the next run', async () => {
    for (let i = 0; i < 3; i++) await room({ invitationExpiresAt: old, invitationPublications: 0 });
    expect(await cleanup.clearExpiredInvitations(database, Date.now(), 2)).toBe(2);
    expect(await cleanup.countRoomCleanup(database)).toMatchObject({ expiredInvitations: 1 });
  });

  it('the operator script prints the numbers and changes nothing', async () => {
    const hash = await room({ invitationExpiresAt: old, invitationPublications: 1 });
    const { stdout } = await promisify(execFile)(process.execPath, ['-r', 'ts-node/register', 'scripts/roomCleanupCount.ts'], { env: { PATH: process.env.PATH, MONGO_URI: uri, MONGO_DB_NAME: name } });
    expect(JSON.parse(stdout)).toMatchObject({ expiredInvitations: 1 }); expect(stdout).not.toContain(hash);
    expect(await read(hash)).toMatchObject({ expired: false });
  }, 120_000);
});
