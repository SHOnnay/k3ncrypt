import { createHash, timingSafeEqual } from 'crypto';
import db from '../db';
import { filesStoreConfigured } from '../db/filesDb';
import { LINK_COLLECTION, OFFLINE_MESSAGE_COLLECTION } from '../db/const';
import { STORAGE_CAPS } from '../db/storageCaps';
import { privateCallWakeCounters } from '../push/callWake';
import { privateWakeCounters } from '../push/privateWake';
import { eventCounts } from './eventCounters';

export { countEvent, countJoinRejection, testOnlyResetMetrics, type MetricEvent } from './eventCounters';

/** Operator counters with no identifiers: no rooms, devices, addresses, tokens, IPs or timestamps of single events. */
const startedAt = Date.now();

/** Off unless K3NCRYPT_METRICS_TOKEN (32+ characters) is set. Compared in constant time. */
export const metricsAuthorized = (authorization: string | undefined): boolean => {
  const token = process.env.K3NCRYPT_METRICS_TOKEN;
  if (!token || token.length < 32 || !authorization?.startsWith('Bearer ')) return false;
  const digest = (value: string): Buffer => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(authorization.slice(7)), digest(token));
};
export const metricsConfigured = (): boolean => (process.env.K3NCRYPT_METRICS_TOKEN?.length ?? 0) >= 32;

export const metricsSnapshot = async (): Promise<Record<string, unknown>> => {
  const database = db.getDatabase();
  const size = async (name: string): Promise<number | null> => database ? database.collection(name).estimatedDocumentCount().catch(() => null) : null;
  return {
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    // K3-209 D counters show only on a relay that has a files cluster.
    events: Object.fromEntries(Object.entries(eventCounts()).filter(([name]) => !name.startsWith('files_') || filesStoreConfigured())),
    wake: database ? { message: privateWakeCounters(database), call: privateCallWakeCounters(database) } : null,
    storage: {
      waitingEnvelopes: { count: await size(OFFLINE_MESSAGE_COLLECTION), cap: STORAGE_CAPS.offlineGlobal },
      rooms: { count: await size(LINK_COLLECTION), cap: STORAGE_CAPS.rooms },
      devices: { count: await size('device_lifecycle'), cap: STORAGE_CAPS.devices },
    },
  };
};
