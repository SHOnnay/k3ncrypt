import 'dotenv/config';
import { MongoClient } from 'mongodb';
import { countRoomCleanup } from '../backend/security/roomCleanup';

/**
 * K3-802 dry run for the operator: prints how many rows K3NCRYPT_ROOM_CLEANUP=on would change. Reads only: it does not use
 * the relay's own connection helper, because that applies migrations outside production. Prints numbers, never ids or the URI.
 *   MONGO_URI=... MONGO_DB_NAME=... npx ts-node scripts/roomCleanupCount.ts
 */
async function run(): Promise<void> {
  if (!process.env.MONGO_URI || !process.env.MONGO_DB_NAME) throw new Error('DATABASE_REQUIRED');
  const client = new MongoClient(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10_000 });
  try { await client.connect(); process.stdout.write(`${JSON.stringify(await countRoomCleanup(client.db(process.env.MONGO_DB_NAME)))}\n`); }
  finally { await client.close(); }
}
void run().catch((error: unknown) => { process.stderr.write(`Count failed (${error instanceof Error ? error.name : 'unknown'}). Nothing was changed.\n`); process.exitCode = 1; });
