import { MongoClient, ServerApiVersion, type Db } from 'mongodb';
import { applyFilesMigrations } from './filesMigrations';

/**
 * K3-209 D (ADR 0011): the separate files cluster. Unset variables mean no second client at all. The client connects on
 * first use and reconnects by itself, so startup, readiness and messages never wait for it.
 */
let client: MongoClient | undefined;
let database: Db | undefined;
export const filesStoreConfigured = (): boolean => !!process.env.K3NCRYPT_FILES_MONGO_URI && !!process.env.K3NCRYPT_FILES_MONGO_DB_NAME;
export const getFilesDatabase = (): Db | undefined => {
  if (!filesStoreConfigured()) return undefined;
  // Not strict, unlike the main client: dbStats, which the global cap needs, is outside the stable API.
  client ??= new MongoClient(process.env.K3NCRYPT_FILES_MONGO_URI!, { maxPoolSize: 5, serverSelectionTimeoutMS: 5000, serverApi: { version: ServerApiVersion.v1, strict: false, deprecationErrors: true } });
  database ??= client.db(process.env.K3NCRYPT_FILES_MONGO_DB_NAME);
  return database;
};
/** Creates the indexes of the files cluster. False when none is configured. */
export const migrateFilesDb = async (): Promise<boolean> => {
  const target = getFilesDatabase(); if (!target) return false;
  await applyFilesMigrations(target); return true;
};
export const disconnectFilesDb = async (): Promise<void> => { const open = client; client = undefined; database = undefined; await open?.close(); };
