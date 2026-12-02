import db from '../db';
import { pushConfigured } from '../push/privateWake';
import { wakeSchemaReady } from '../push/durableWakeStore';
import { countEvent } from './metrics';

let messagingRelayReady = false;
let syncRelayReady = false;
let privateNetworkRelayReady = false;

export const markRelayReady = (relay: 'messaging' | 'sync' | 'private-network'): void => {
  if (relay === 'messaging') messagingRelayReady = true;
  else if (relay === 'sync') syncRelayReady = true;
  else privateNetworkRelayReady = true;
};

export const healthStatus = (): { status: 'ok' } => ({ status: 'ok' });

/** Readiness deliberately checks dependencies while liveness remains process-only. */
export const readinessStatus = async (): Promise<{ status: 'ready'; dependencies: Record<string, 'ready'> }> => {
  if (!messagingRelayReady || !syncRelayReady || !privateNetworkRelayReady) throw new Error('Relay initialization incomplete.');
  await db.ping();
  if (!db.persistentStorageReady()) throw new Error('Persistent storage unavailable.');
  if (!await db.requiredIndexesReady()) throw new Error('Required database migrations are incomplete.');
  // 2026-12-01: a database move silently dropped the push wake schema and every call/message wake was dropped for days.
  // With push configured, a missing wake schema now fails readiness and logs loudly instead of degrading silently.
  const database = db.getDatabase();
  if (pushConfigured() && database && !await wakeSchemaReady(database)) {
    countEvent('wake_schema_not_ready');
    console.error('WAKE_SCHEMA_NOT_READY: push is configured but the wake schema (indexes/validators) is missing; calls and message wakes are dropped. Run the wake schema migration.');
    throw new Error('Push wake schema is missing.');
  }
  return { status: 'ready', dependencies: { database: 'ready', messagingRelay: 'ready', syncRelay: 'ready', privateNetworkRelay: 'ready' } };
};
