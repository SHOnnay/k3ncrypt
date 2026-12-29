import type { MongoClient } from 'mongodb';
import { disconnectFilesDb, filesStoreConfigured, getFilesDatabase, migrateFilesDb } from './filesDb';
const names = ['K3NCRYPT_FILES_MONGO_URI', 'K3NCRYPT_FILES_MONGO_DB_NAME'] as const;
afterEach(async () => { for (const name of names) delete process.env[name]; await disconnectFilesDb(); });

test('without both files values there is no second database and nothing to migrate', async () => {
  expect(filesStoreConfigured()).toBe(false); expect(getFilesDatabase()).toBeUndefined(); await expect(migrateFilesDb()).resolves.toBe(false);
  process.env.K3NCRYPT_FILES_MONGO_URI = 'mongodb://127.0.0.1:1'; expect(getFilesDatabase()).toBeUndefined();
});
test('the second client is one small pool with a 5 s selection timeout, and opening it does not connect', async () => {
  process.env.K3NCRYPT_FILES_MONGO_URI = 'mongodb://127.0.0.1:1'; process.env.K3NCRYPT_FILES_MONGO_DB_NAME = 'k3n_files';
  const database = getFilesDatabase()!; expect(filesStoreConfigured()).toBe(true); expect(getFilesDatabase()).toBe(database);
  expect(database.databaseName).toBe('k3n_files'); expect((database as unknown as { client: MongoClient }).client.options).toMatchObject({ maxPoolSize: 5, serverSelectionTimeoutMS: 5000, waitQueueTimeoutMS: 5000, socketTimeoutMS: 30_000, connectTimeoutMS: 5000 });
});
