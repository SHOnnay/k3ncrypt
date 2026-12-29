/**
 * What the relay relies on from the MongoDB driver, on a real local server: value types that come back, error classes and
 * codes that decisions are made on, transactions, and connection strings. Written on driver 6.9 and kept unchanged for 7.x,
 * so a driver upgrade that changes one of these fails here and not in production.
 */
import { randomBytes } from 'crypto';
import dns from 'dns';
import { createServer, connect, type AddressInfo, type Server, type Socket } from 'net';
import { inspect } from 'util';
import { Binary, Long, MongoClient, MongoDriverError, MongoError, MongoNetworkError, MongoServerError, MongoServerSelectionError, ServerApiVersion, type Db } from 'mongodb';
import { applyMigrations } from './migrations';
import { createFilesClient } from './filesClient';

const uri = process.env.K3NCRYPT_RETENTION_MONGO_URI;
const suite = uri?.startsWith('mongodb://127.0.0.1:') ? describe : describe.skip;
/** Stands in for DNS, whichever of the lookup functions the driver calls. Returns the names asked for. */
const stubDns = (srvName: string, port: number, txt: string[][]): { asked: string[]; restore: () => void } => {
  const asked: string[] = []; const answer = { SRV: [{ name: srvName, port, priority: 0, weight: 0 }], TXT: txt };
  const look = (type: string) => async (hostname: string) => { asked.push(`${type} ${hostname}`); return answer[type as 'SRV' | 'TXT'] as never; };
  const spies = [jest.spyOn(dns.promises, 'resolveSrv').mockImplementation(look('SRV')), jest.spyOn(dns.promises, 'resolveTxt').mockImplementation(look('TXT')),
    jest.spyOn(dns.promises, 'resolve').mockImplementation(((hostname: string, type: string) => look(type)(hostname)) as never)];
  return { asked, restore: () => { for (const spy of spies) spy.mockRestore(); } };
};
const failure = async (work: Promise<unknown>): Promise<unknown> => { try { await work; } catch (error) { return error; } throw new Error('expected a failure'); };

suite('MongoDB driver contract', () => {
  const name = `k3ncrypt_driver_${randomBytes(6).toString('hex')}`;
  // The options of the relay's main client.
  const strict = { serverApi: { version: ServerApiVersion.v1, strict: true, deprecationErrors: true } };
  let client: MongoClient; let db: Db;
  beforeAll(async () => { client = new MongoClient(uri!, strict); await client.connect(); db = client.db(name); });
  afterAll(async () => { await db.dropDatabase(); await client.close(); });

  describe('values', () => {
    test.each([0, 1, 255, 256, 65_536 + 7])('%i bytes come back as a Binary with exactly those bytes', async (size) => {
      const sent = randomBytes(size); const rows = db.collection<{ _id: string; asBuffer: Buffer | Binary; asBinary: Binary }>('bytes');
      await rows.insertOne({ _id: `s${size}`, asBuffer: sent, asBinary: new Binary(sent) });
      const row = (await rows.findOne({ _id: `s${size}` }))!;
      for (const value of [row.asBuffer, row.asBinary] as Binary[]) {
        expect(value).toBeInstanceOf(Binary); expect(value.sub_type).toBe(Binary.SUBTYPE_DEFAULT);
        expect(value.position).toBe(size); expect(value.length()).toBe(size); expect(value.buffer.byteLength).toBeGreaterThanOrEqual(size);
        expect(Buffer.from(value.value()).equals(sent)).toBe(true);
        expect(Buffer.from(value.buffer.subarray(0, value.length())).equals(sent)).toBe(true);
      }
      // Equality on bytes is how a retried chunk is recognised.
      expect(await rows.countDocuments({ asBinary: new Binary(sent) })).toBe(1);
    });
    test('64-bit counters stay Long when asked for and become numbers otherwise', async () => {
      const rows = db.collection<{ _id: string; n: Long | number }>('longs');
      await rows.insertOne({ _id: 'a', n: Long.ZERO });
      const next = await rows.findOneAndUpdate({ _id: 'a' }, [{ $set: { n: { $add: ['$n', Long.ONE] } } }], { returnDocument: 'after', promoteLongs: false });
      expect(Long.isLong(next!.n)).toBe(true); expect((next!.n as Long).add(Long.ONE).toString()).toBe('2');
      expect((await rows.findOne({ _id: 'a' }))!.n).toBe(1);
      expect(await rows.findOne({ _id: 'a', n: next!.n })).not.toBeNull();
    });
    test('dates, nulls and absent fields', async () => {
      const at = new Date(1_800_000_000_123); await db.collection('plain').insertOne({ at, none: null, gone: undefined });
      const row = (await db.collection('plain').findOne({}))!;
      expect(row.at).toBeInstanceOf(Date); expect(row.at.getTime()).toBe(at.getTime()); expect(row.none).toBeNull(); expect(row.gone ?? null).toBeNull();
    });
    test('findOneAndUpdate answers the document itself, or null', async () => {
      const rows = db.collection<{ _id: string; v: number }>('fam'); await rows.insertOne({ _id: 'a', v: 1 });
      expect(await rows.findOneAndUpdate({ _id: 'a' }, { $inc: { v: 1 } }, { returnDocument: 'after' })).toEqual({ _id: 'a', v: 2 });
      expect(await rows.findOneAndUpdate({ _id: 'b' }, { $inc: { v: 1 } })).toBeNull();
    });
    test('a cursor over many small rows returns every row once, with and without a batch size', async () => {
      const rows = db.collection<{ _id: number }>('many'); await rows.insertMany(Array.from({ length: 2_500 }, (_, _id) => ({ _id })));
      expect((await rows.find().sort({ _id: 1 }).toArray()).map((row) => row._id)).toEqual(Array.from({ length: 2_500 }, (_, i) => i));
      let seen = 0; for await (const row of rows.find().batchSize(32)) { expect(typeof row._id).toBe('number'); seen++; } expect(seen).toBe(2_500);
    });
  });

  describe('errors', () => {
    test('a duplicate key is a server error with code 11000, alone and in a bulk write', async () => {
      const rows = db.collection<{ _id: string }>('dup'); await rows.insertOne({ _id: 'a' });
      const single = await failure(rows.insertOne({ _id: 'a' })); const bulk = await failure(rows.bulkWrite([{ insertOne: { document: { _id: 'a' } } }]));
      expect(single).toBeInstanceOf(MongoServerError); for (const error of [single, bulk]) expect((error as { code: unknown }).code).toBe(11000);
    });
    test('a time limit reached on the server is an answer of the server, not a driver or network error', async () => {
      const admin = new MongoClient(uri!); // the fail command is outside the stable API
      try {
        const rows = admin.db(name).collection('slow'); await rows.insertMany(Array.from({ length: 2_000 }, (_, i) => ({ i })));
        const error = await failure(rows.aggregate([{ $lookup: { from: 'slow', pipeline: [{ $match: { $expr: { $gt: ['$i', -1] } } }], as: 'all' } }, { $unwind: '$all' }, { $group: { _id: null, n: { $sum: 1 } } }], { maxTimeMS: 1 }).toArray());
        expect(error).toBeInstanceOf(MongoServerError); expect(error).not.toBeInstanceOf(MongoDriverError); expect(error).not.toBeInstanceOf(MongoNetworkError);
        expect((error as MongoServerError).codeName).toBe('MaxTimeMSExpired');
      } finally { await admin.close(); }
    });
    test('a command outside the stable API is refused on the strict client', async () => {
      expect((await failure(db.command({ dbStats: 1 })) as MongoServerError).codeName).toBe('APIStrictError');
      const files = createFilesClient(uri!); try { expect((await files.db(name).stats()).ok).toBe(1); } finally { await files.close(); }
    });
  });

  describe('transactions', () => {
    const concern = { readConcern: { level: 'snapshot' as const }, writeConcern: { w: 'majority' as const, wtimeoutMS: 5000 }, maxCommitTimeMS: 5000 };
    test('two transactions on one document: the second fails with the label that allows a retry, and the retry sees the first', async () => {
      const rows = db.collection<{ _id: string; v: number }>('tx'); await rows.insertOne({ _id: 'a', v: 0 });
      const one = client.startSession(); const two = client.startSession();
      try {
        one.startTransaction(concern); two.startTransaction(concern);
        await rows.updateOne({ _id: 'a' }, { $inc: { v: 1 } }, { session: one }); await rows.findOne({ _id: 'a' }, { session: two }).catch(() => undefined);
        const error = await failure(rows.updateOne({ _id: 'a' }, { $inc: { v: 1 } }, { session: two })) as MongoServerError;
        expect(error.hasErrorLabel('TransientTransactionError')).toBe(true); expect(error.codeName).toBe('WriteConflict');
        await two.abortTransaction(); await one.commitTransaction();
        two.startTransaction(concern); expect((await rows.findOne({ _id: 'a' }, { session: two }))!.v).toBe(1);
        await rows.updateOne({ _id: 'a' }, { $inc: { v: 1 } }, { session: two }); await two.commitTransaction();
      } finally { await one.endSession(); await two.endSession(); }
      expect((await rows.findOne({ _id: 'a' }))!.v).toBe(2);
    });
    test('an abort, and a session closed in the middle, leave nothing behind', async () => {
      const rows = db.collection<{ _id: string }>('undone'); await db.createCollection('undone');
      const session = client.startSession(); session.startTransaction(concern); await rows.insertOne({ _id: 'a' }, { session }); expect(session.inTransaction()).toBe(true);
      await session.abortTransaction(); expect(session.inTransaction()).toBe(false); await session.endSession();
      const dropped = client.startSession(); dropped.startTransaction(concern); await rows.insertOne({ _id: 'b' }, { session: dropped }); await dropped.endSession();
      expect(await rows.countDocuments()).toBe(0);
    });
  });

  describe('connecting', () => {
    const port = Number(uri?.match(/:(\d+)/)?.[1]); // also evaluated when the suite is skipped
    let proxy: Server; let open: Socket[] = [];
    beforeAll(async () => {
      proxy = createServer((socket) => { const up = connect(port, '127.0.0.1'); open.push(socket, up); socket.pipe(up).pipe(socket); for (const s of [socket, up]) s.on('error', () => undefined); });
      await new Promise<void>((resolve) => { proxy.listen(0, '127.0.0.1', resolve); });
    });
    afterAll(async () => { for (const socket of open) socket.destroy(); await new Promise<void>((resolve) => { proxy.close(() => resolve()); }); });

    test('nobody listening: connect() rejects with a server selection error', async () => {
      const absent = new MongoClient('mongodb://127.0.0.1:1/', { ...strict, serverSelectionTimeoutMS: 300 });
      try { expect(await failure(absent.connect())).toBeInstanceOf(MongoServerSelectionError); } finally { await absent.close(); }
    });
    test('a wrong password: connect() rejects, and the error does not hold it', async () => {
      const wrong = new MongoClient(uri!.replace('mongodb://', 'mongodb://nobody:synthetic-wrong-pass@'), { ...strict, serverSelectionTimeoutMS: 2_000 });
      try { const error = await failure(wrong.connect()); expect(error).toBeInstanceOf(MongoError); expect((error as MongoServerError).code).toBe(18); expect(inspect(error, { depth: 9 })).not.toContain('synthetic-wrong-pass'); } finally { await wrong.close(); }
    });
    test('a malformed string throws at construction', () => { for (const bad of ['', 'http://127.0.0.1/', 'mongodb://', 'mongodb://u:p@/x']) expect(() => new MongoClient(bad, strict)).toThrow(); });
    test('a connection lost while waiting for the answer is a network error, and the client recovers', async () => {
      const cut = new MongoClient(`mongodb://127.0.0.1:${(proxy.address() as AddressInfo).port}/?directConnection=true&retryWrites=false`, { ...strict, maxPoolSize: 1 });
      try {
        const rows = cut.db(name).collection('cut'); await rows.insertOne({ n: 0 });
        for (const socket of open) socket.unpipe(); // the server's answer no longer reaches the client
        const work = failure(rows.insertOne({ n: 1 })); setTimeout(() => { for (const socket of open) socket.destroy(); open = []; }, 100);
        const error = await work; expect(error).toBeInstanceOf(MongoNetworkError); expect(error).not.toBeInstanceOf(MongoServerError);
        expect((await rows.insertOne({ n: 2 })).acknowledged).toBe(true);
      } finally { await cut.close(); }
    });
    test('an Atlas-style mongodb+srv string: SRV and TXT are read, hosts and options are applied', async () => {
      const names = stubDns('shard-00-00.abcde.mongodb.example', port, [['authSource=admin&replicaSet=' + new URL(uri!).searchParams.get('replicaSet')]]);
      const looked: string[] = [];
      const atlas = new MongoClient('mongodb+srv://cluster0.abcde.mongodb.example/?retryWrites=true&w=majority&appName=relay&tls=false', { ...strict,
        lookup: ((hostname: string, options: { all?: boolean }, done: (...args: unknown[]) => void) => { looked.push(hostname); if (options.all) done(null, [{ address: '127.0.0.1', family: 4 }]); else done(null, '127.0.0.1', 4); }) as never });
      try {
        await atlas.connect(); expect((await atlas.db(name).command({ ping: 1 })).ok).toBe(1);
        expect(names.asked.sort()).toEqual(['SRV _mongodb._tcp.cluster0.abcde.mongodb.example', 'TXT cluster0.abcde.mongodb.example']);
        expect(looked[0]).toBe('shard-00-00.abcde.mongodb.example'); expect(atlas.options.replicaSet).toBe(new URL(uri!).searchParams.get('replicaSet'));
      } finally { await atlas.close(); names.restore(); }
    });
    test('SRV answers outside the domain are refused', async () => {
      const names = stubDns('shard.elsewhere.example', port, []);
      const away = new MongoClient('mongodb+srv://cluster0.abcde.mongodb.example/', { ...strict, serverSelectionTimeoutMS: 300 });
      try { await expect(away.connect()).rejects.toThrow(/does not share hostname|does not match/i); } finally { await away.close(); names.restore(); }
    });
    test('defaults the relay leaves alone: 100 connections, retried reads and writes, 30 s selection', async () => {
      const plain = new MongoClient(uri!, strict); const o = plain.options;
      expect({ max: o.maxPoolSize, min: o.minPoolSize, idle: o.maxIdleTimeMS, wait: o.waitQueueTimeoutMS, reads: o.retryReads, writes: o.retryWrites, select: o.serverSelectionTimeoutMS, connect: o.connectTimeoutMS, socket: o.socketTimeoutMS, beat: o.heartbeatFrequencyMS })
        .toEqual({ max: 100, min: 0, idle: 0, wait: 0, reads: true, writes: true, select: 30_000, connect: 30_000, socket: 0, beat: 10_000 });
      await plain.close();
    });
  });

  test('migrations run twice on the strict client and give the same named indexes', async () => {
    const list = async () => { const out: Record<string, unknown> = {}; for (const { name: collection } of await db.listCollections().toArray()) out[collection] = (await db.collection(collection).listIndexes().toArray()).map((index) => index.name).sort(); return out; };
    await applyMigrations(db); const first = await list(); await applyMigrations(db); expect(await list()).toEqual(first);
    expect(first.offline_messages).toEqual(expect.arrayContaining(['channel_1_mailbox_1_slot_1', 'dedupeKey_1', 'expiresAt_1', 'senderDevice_1_state_1'])); expect(first.attachment_chunks).toEqual(expect.arrayContaining(['attachmentId_1_index_1', 'purgeAt_1']));
  });
});
