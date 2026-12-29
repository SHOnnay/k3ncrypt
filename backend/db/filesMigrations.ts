import type { Db } from 'mongodb';
import { FILES_COLLECTIONS } from '../attachments/filesStore';

/**
 * K3-209 D (ADR 0011): indexes of the separate files cluster. Additive and idempotent; the main database is not touched.
 * The transfer index comes last: every file lookup names it as its hint, so files work only once both TTL indexes exist.
 */
export const applyFilesMigrations = async (database: Db): Promise<void> => {
  await database.collection(FILES_COLLECTIONS.chunks).createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 });
  await database.collection(FILES_COLLECTIONS.chunks).createIndex({ account: 1, transferId: 1 });
  await database.collection(FILES_COLLECTIONS.ledgers).createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 });
  await database.collection(FILES_COLLECTIONS.ledgers).createIndex({ 'transfers.context.transferId': 1 }, { unique: true, partialFilterExpression: { 'transfers.0': { $exists: true } } });
};
