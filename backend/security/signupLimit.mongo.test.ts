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
  type Owner = ReturnType<typeof newDevice>;
  const proof = async (owner: Owner, account: string, operation: string, epoch = 1) => { const at = Date.now(); return post('proof', sealed({ version: 1, requestId: randomUUID(), accountIdentityReference: account, deviceId: owner.deviceId, deviceIdentityReference: `ref-${owner.deviceId}`, operation, nonce: nonce(), epoch, createdAt: at, expiresAt: at + 30_000 }, owner.keys), '192.0.2.1'); };
  const link = async (owner: Owner, account: string, target = newDevice()) => {
    const deviceAuthorizationProof = (await proof(owner, account, 'device-control')).body as { nonce: string }; const at = Date.now();
    const event = sealed({ version: 1, eventId: randomUUID(), accountIdentityReference: account, issuerDeviceId: owner.deviceId, issuerIdentityReference: `ref-${owner.deviceId}`, issuerEpoch: 1,
      targetDeviceId: target.deviceId, targetIdentityReference: `ref-${target.deviceId}`, targetVerificationKey: rawKey(target.keys), targetFingerprint: `ref-${target.deviceId}`, createdAt: at, expiresAt: at + 30_000, nonce: nonce() }, owner.keys);
    return post('enrollment', { event, deviceAuthorizationProof, proofNonce: deviceAuthorizationProof.nonce }, '192.0.2.1');
  };
  const newAccount = async () => { const owner = newDevice(); const account = ((await post('bootstrap', owner.body, '192.0.2.1')).body as { accountIdentityReference: string }).accountIdentityReference; return { owner, account }; };
  const rows = (account: string) => database.collection('device_lifecycle').countDocuments({ accountIdentityReference: account });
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
    expect((await proof(owner, account.accountIdentityReference, 'relay:message')).status).toBe(200);
    expect((await link(owner, account.accountIdentityReference)).status).toBe(201);
  });

  it('stores and logs no address, and counts outcomes in the operator metrics', async () => {
    await start({ K3NCRYPT_SIGNUP_ADDRESS_PER_DAY: '1', K3NCRYPT_SIGNUP_GLOBAL_PER_HOUR: '2' });
    const lines: unknown[] = []; const spies = (['log', 'info', 'warn', 'error'] as const).map((level) => jest.spyOn(console, level).mockImplementation((...args) => { lines.push(args); }));
    try { for (const address of ['198.51.100.7', '198.51.100.7', '198.51.100.8', '198.51.100.9']) await signup(address); } finally { spies.forEach((spy) => spy.mockRestore()); }
    const stored: unknown[] = []; for (const { name: c } of await database.listCollections().toArray()) stored.push(c, await database.collection(c).find().toArray());
    const { addressKey, addressPrefix } = await import('./addressKey'); const text = JSON.stringify([stored, lines]);
    expect(text).not.toContain('198.51.100'); expect(text).not.toContain(addressKey(addressPrefix('198.51.100.7')));
    // The only line allowed is the numbers-only proxy shape (once per process), with exactly these fields.
    const shape = /^\{"timestamp":"[^"]+","level":"info","event":"proxy_shape","entries":\d+,"clientFromEnd":\d+\}$/;
    expect(lines.filter((line) => !(Array.isArray(line) && line.length === 1 && shape.test(String(line[0]))))).toEqual([]);
    const metrics = await request(app).get('/api/metrics').set('Authorization', `Bearer ${'m'.repeat(32)}`);
    expect(metrics.body.events).toMatchObject({ signup_accepted: 2, signup_refused_address: 1, signup_refused_global: 1 });
  });

  it('an account holds at most 8 devices, and keeps working when it is full', async () => {
    const { owner, account } = await newAccount();
    for (let i = 0; i < 7; i += 1) expect((await link(owner, account)).status).toBe(201);
    const refused = await link(owner, account);
    expect(refused.status).toBe(409); expect(refused.body).toEqual({ error: 'Device limit reached' }); expect(await rows(account)).toBe(8);
    expect(await database.collection('device_identity_registry').countDocuments()).toBe(8);
    expect((await proof(owner, account, 'relay:message')).status).toBe(200);
    const other = await newAccount(); expect((await link(other.owner, other.account)).status).toBe(201);
  });

  it('parallel links cannot pass the device limit', async () => {
    const { owner, account } = await newAccount();
    for (let i = 0; i < 6; i += 1) expect((await link(owner, account)).status).toBe(201);
    const statuses = (await Promise.all(Array.from({ length: 12 }, () => link(owner, account)))).map((response) => response.status);
    expect(statuses.filter((status) => status === 201)).toHaveLength(1); expect(await rows(account)).toBe(8);
  });

  it('abandoned and revoked links give their place back after 30 days; active devices do not', async () => {
    const { owner, account } = await newAccount(); const old = Date.now() - 31 * 24 * 3_600_000;
    const row = (state: string, createdAt: number) => ({ accountIdentityReference: account, deviceId: randomUUID(), state, createdAt });
    await database.collection('device_lifecycle').insertMany([...Array.from({ length: 5 }, () => row('active', old)), row('revoked', Date.now()), ...Array.from({ length: 9 }, () => row('pending', old)), row('revoked', old)]);
    expect((await link(owner, account)).status).toBe(201); expect((await link(owner, account)).status).toBe(409);
  });

  it('an account already above the limit keeps working and only cannot link more', async () => {
    const { owner, account } = await newAccount();
    await database.collection('device_lifecycle').insertMany(Array.from({ length: 20 }, () => ({ accountIdentityReference: account, deviceId: randomUUID(), state: 'active', createdAt: 1 })));
    expect((await proof(owner, account, 'relay:message')).status).toBe(200); expect((await link(owner, account)).status).toBe(409); expect(await rows(account)).toBe(21);
  });

  it('linking respects the global device cap, and existing devices still get proofs', async () => {
    const { owner, account } = await newAccount();
    await database.collection('device_lifecycle').insertMany(Array.from({ length: 1_999 }, () => ({ accountIdentityReference: randomUUID(), deviceId: randomUUID(), createdAt: 1 })));
    const refused = await link(owner, account);
    expect(refused.status).toBe(503); expect(refused.body.error).toBe('K3NCRYPT is full right now. Try again later.');
    expect((await proof(owner, account, 'relay:message')).status).toBe(200); expect(await rows(account)).toBe(1);
  });
});
