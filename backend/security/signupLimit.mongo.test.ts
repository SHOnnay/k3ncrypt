import { generateKeyPairSync, randomUUID, sign } from 'crypto';
import request from 'supertest';
import { MongoClient, type Db } from 'mongodb';
import type { Express } from 'express';

// On a real, disposable loopback Mongo (scripts/test-mongo.sh). Never Atlas.
const uri = process.env.K3NCRYPT_RETENTION_MONGO_URI;
const suite = uri?.startsWith('mongodb://127.0.0.1:') ? describe : describe.skip;

type Keys = ReturnType<typeof generateKeyPairSync>;
const sealed = <T extends object>(value: T, keys: Keys) => ({ ...value, signature: sign(null, Buffer.from(JSON.stringify(value)), keys.privateKey).toString('base64url') });
const rawKey = (keys: Keys) => keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');
const nonce = () => randomUUID().replace(/-/g, '');
const newDevice = (lifetimeMs = 30_000) => {
  const keys = generateKeyPairSync('ed25519'); const deviceId = randomUUID(); const createdAt = Date.now();
  const body = sealed({ version: 1, requestId: randomUUID(), deviceId, deviceIdentityReference: `ref-${deviceId}`, verificationKey: rawKey(keys), fingerprint: `ref-${deviceId}`, createdAt, expiresAt: createdAt + lifetimeMs, nonce: nonce() }, keys);
  return { keys, deviceId, body };
};

suite('signup limit through the real app on real Mongo', () => {
  const name = `k3ncrypt_signup_${nonce()}`; const saved = { ...process.env };
  let raw: MongoClient; let database: Db; let app: Express; let db: typeof import('../db').default;
  /** A fresh module graph is what a relay restart does to memory. */
  const start = async (limits: Record<string, string> = {}) => {
    await db?.disconnectDb(); jest.resetModules();
    for (const key of ['ADDRESS_PER_DAY', 'GLOBAL_PER_HOUR', 'GLOBAL_PER_DAY']) delete process.env[`K3NCRYPT_SIGNUP_${key}`];
    Object.assign(process.env, { MONGO_URI: uri, MONGO_DB_NAME: name, K3NCRYPT_DEVICE_TRUST_PROOF_SECRET: 's'.repeat(48), K3NCRYPT_TRUST_PROXY: 'true', K3NCRYPT_METRICS_TOKEN: 'm'.repeat(32) }, limits);
    db = (await import('../db')).default; await db.connectDb(); app = (await import('../../app')).default;
  };
  const post = (path: string, body: object, address: string) => request(app).post(`/api/device-trust/${path}`).set('X-Forwarded-For', address).send(body);
  const signup = async (address: string) => (await post('bootstrap', newDevice().body, address)).status;
  beforeAll(async () => { raw = new MongoClient(uri!); await raw.connect(); database = raw.db(name); });
  beforeEach(async () => { await start(); for (const c of ['device_lifecycle', 'device_identity_registry', 'device_proof_nonces']) await database.collection(c).deleteMany({}); });
  afterAll(async () => { await database?.dropDatabase(); await raw?.close(); await db?.disconnectDb(); process.env = saved; });

  it('accepts 16 accounts from one home, then refuses with a plain 429 and creates nothing', async () => {
    for (let i = 0; i < 16; i += 1) expect(await signup('192.0.2.1')).toBe(201);
    const refused = await post('bootstrap', newDevice().body, '192.0.2.1');
    expect(refused.status).toBe(429); expect(refused.body).toEqual({ error: 'Rate limit exceeded' }); expect(refused.headers['retry-after']).toBe('3600');
    for (const c of ['device_lifecycle', 'device_identity_registry', 'device_proof_nonces']) expect(await database.collection(c).countDocuments()).toBe(16);
    expect(await signup('192.0.2.2')).toBe(201);
  });

  it('a client cannot choose its key: earlier X-Forwarded-For entries are ignored and one IPv6 home is one key', async () => {
    await start({ K3NCRYPT_SIGNUP_ADDRESS_PER_DAY: '1' });
    expect(await signup('203.0.113.1, 192.0.2.1')).toBe(201); expect(await signup('203.0.113.2, 192.0.2.1')).toBe(429);
    expect(await signup('2001:db8:1:ab00::1')).toBe(201); expect(await signup('2001:db8:1:ab07::2')).toBe(429);
  });

  it('counts accounts across restarts for everyone, and forgets addresses', async () => {
    const limits = { K3NCRYPT_SIGNUP_ADDRESS_PER_DAY: '1', K3NCRYPT_SIGNUP_GLOBAL_PER_HOUR: '3' };
    await start(limits); expect(await signup('192.0.2.1')).toBe(201); expect(await signup('192.0.2.2')).toBe(201);
    await start(limits); expect(await signup('192.0.2.1')).toBe(201); expect(await signup('192.0.2.9')).toBe(429);
  });

  it('counts new accounts, not devices linked to an old account', async () => {
    await start({ K3NCRYPT_SIGNUP_GLOBAL_PER_DAY: '1' });
    const old = Date.now() - 48 * 3_600_000;
    await database.collection('device_lifecycle').insertMany([{ accountIdentityReference: 'old', deviceId: 'a', createdAt: old }, ...['b', 'c'].map((deviceId) => ({ accountIdentityReference: 'old', deviceId, createdAt: Date.now() }))]);
    expect(await signup('192.0.2.1')).toBe(201); expect(await signup('192.0.2.2')).toBe(429);
  });

  it('invalid and replayed requests keep their old answer and spend nothing', async () => {
    await start({ K3NCRYPT_SIGNUP_ADDRESS_PER_DAY: '2', K3NCRYPT_SIGNUP_GLOBAL_PER_HOUR: '2' });
    const first = newDevice(); expect((await post('bootstrap', first.body, '192.0.2.1')).status).toBe(201);
    for (let i = 0; i < 5; i += 1) {
      expect((await post('bootstrap', first.body, '192.0.2.1')).status).toBe(403);
      expect((await post('bootstrap', { ...newDevice().body, nonce: nonce() }, '192.0.2.1')).status).toBe(403);
      expect((await post('bootstrap', {}, '192.0.2.1')).status).toBe(403);
    }
    expect(await signup('192.0.2.1')).toBe(201); expect(await signup('192.0.2.1')).toBe(429);
  });

  it('with signup exhausted, an existing account still gets proofs and links a second device', async () => {
    await start({ K3NCRYPT_SIGNUP_ADDRESS_PER_DAY: '1', K3NCRYPT_SIGNUP_GLOBAL_PER_HOUR: '1' });
    const owner = newDevice(); const account = (await post('bootstrap', owner.body, '192.0.2.1')).body as { accountIdentityReference: string };
    expect(await signup('192.0.2.1')).toBe(429); expect(await signup('192.0.2.2')).toBe(429);
    const identity = { accountIdentityReference: account.accountIdentityReference, deviceId: owner.deviceId, deviceIdentityReference: `ref-${owner.deviceId}` };
    const proof = async (operation: string) => { const at = Date.now(); return post('proof', sealed({ version: 1, requestId: randomUUID(), ...identity, operation, nonce: nonce(), epoch: 1, createdAt: at, expiresAt: at + 30_000 }, owner.keys), '192.0.2.1'); };
    expect((await proof('relay:message')).status).toBe(200);
    const deviceAuthorizationProof = (await proof('device-control')).body as { nonce: string };
    const target = newDevice(); const at = Date.now();
    const event = sealed({ version: 1, eventId: randomUUID(), accountIdentityReference: identity.accountIdentityReference, issuerDeviceId: identity.deviceId, issuerIdentityReference: identity.deviceIdentityReference, issuerEpoch: 1,
      targetDeviceId: target.deviceId, targetIdentityReference: `ref-${target.deviceId}`, targetVerificationKey: rawKey(target.keys), targetFingerprint: `ref-${target.deviceId}`, createdAt: at, expiresAt: at + 30_000, nonce: nonce() }, owner.keys);
    expect((await post('enrollment', { event, deviceAuthorizationProof, proofNonce: deviceAuthorizationProof.nonce }, '192.0.2.1')).status).toBe(201);
  });

  it('stores and logs no address, and counts outcomes in the operator metrics', async () => {
    await start({ K3NCRYPT_SIGNUP_ADDRESS_PER_DAY: '1', K3NCRYPT_SIGNUP_GLOBAL_PER_HOUR: '2' });
    const lines: unknown[] = []; const spies = (['log', 'info', 'warn', 'error'] as const).map((level) => jest.spyOn(console, level).mockImplementation((...args) => { lines.push(args); }));
    try { for (const address of ['198.51.100.7', '198.51.100.7', '198.51.100.8', '198.51.100.9']) await signup(address); } finally { spies.forEach((spy) => spy.mockRestore()); }
    const stored: unknown[] = []; for (const { name: c } of await database.listCollections().toArray()) stored.push(c, await database.collection(c).find().toArray());
    const { addressKey, addressPrefix } = await import('./addressKey'); const text = JSON.stringify([stored, lines]);
    expect(text).not.toContain('198.51.100'); expect(text).not.toContain(addressKey(addressPrefix('198.51.100.7')));
    expect(lines).toEqual([]);
    const metrics = await request(app).get('/api/metrics').set('Authorization', `Bearer ${'m'.repeat(32)}`);
    expect(metrics.body.events).toMatchObject({ signup_accepted: 2, signup_refused_address: 1, signup_refused_global: 1 });
  });
});
