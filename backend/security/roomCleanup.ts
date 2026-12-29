import type { Db } from 'mongodb';
import { LINK_COLLECTION, OFFLINE_MESSAGE_COLLECTION, PREKEY_COLLECTION } from '../db/const';
import { DAY_MS } from '../db/retention';
import { operationalLog } from '../operations/logger';
import { maintenanceModeEnabled } from '../operations/maintenanceGate';
import { withdrawWakeRoute } from '../push/authenticatedWakeRoutes';

const CLEANUP_BATCH = 200;
const CLEANUP_FIRST_RUN_MS = 10 * 60_000;
const CLEANUP_INTERVAL_MS = 6 * 60 * 60_000;
type Room = { hash: string; deleted?: boolean; expired?: boolean; routingOwners?: { address: string }[] };

/**
 * K3-802: a closed room (deleted or expired) admits nobody and is never reopened, so the record of who was in it has no
 * reader left. Drops the owners, the published keys and the wake routes. The random room id, the state and the capability
 * verifier stay, so the room still answers "gone" and its id cannot be used again. Waiting mail keeps its own 7-day limit.
 *
 * The published keys go before the owners: a publication without an owner record would count as a never-owned room.
 * Safe to repeat. Does nothing for a room that is still open.
 */
export const clearClosedRoom = async (database: Db, channel: string): Promise<boolean> => {
  const rooms = database.collection<Room>(LINK_COLLECTION);
  const closed = { hash: channel, $or: [{ deleted: true }, { expired: true }] };
  const room = await rooms.findOne(closed, { projection: { 'routingOwners.address': 1 } });
  if (!room) return false;
  const publications = await database.collection<{ address: string }>(PREKEY_COLLECTION).find({ channel }, { projection: { address: 1 } }).toArray();
  await database.collection(PREKEY_COLLECTION).deleteMany({ channel });
  for (const address of new Set([...(room.routingOwners ?? []), ...publications].map((entry) => entry.address))) await withdrawWakeRoute(database, channel, address);
  await rooms.updateOne(closed, { $unset: { routingOwners: '' } });
  return true;
};

/** How long an invitation that nobody accepted is kept after its 24 hours are over. Server time only. */
export const EXPIRED_INVITATION_GRACE_MS = 7 * DAY_MS;

/**
 * An invitation that can never become a chat: its 24 hours ended more than a week ago (from then on the relay refuses to
 * let anybody join) and at most its creator ever published an address. Rooms from before invitations had an end date do
 * not match. Any sign of a second person keeps the room: a second publication, a second owner, or a message.
 */
const expiredInvitation = (now: number) => ({
  deleted: { $ne: true }, expired: { $ne: true }, invitationExpiresAt: { $type: 'date' as const, $lt: new Date(now - EXPIRED_INVITATION_GRACE_MS) },
  invitationPublications: { $in: [0, 1] }, 'routingOwners.1': { $exists: false },
});
const shared = async (database: Db, channel: string): Promise<boolean> =>
  await database.collection(PREKEY_COLLECTION).countDocuments({ channel }, { limit: 2 }) > 1 ||
  !!await database.collection(OFFLINE_MESSAGE_COLLECTION).findOne({ channel }, { projection: { _id: 1 } });

async function* expiredInvitations(database: Db, now: number): AsyncGenerator<string> {
  for await (const room of database.collection<Room>(LINK_COLLECTION).find(expiredInvitation(now), { projection: { hash: 1 } }).batchSize(100)) {
    if (!await shared(database, room.hash)) yield room.hash;
  }
}

/** Marks each such invitation expired (clients show "this invitation has expired") and drops who made it. */
export const clearExpiredInvitations = async (database: Db, now = Date.now(), limit = CLEANUP_BATCH): Promise<number> => {
  let cleared = 0;
  for await (const channel of expiredInvitations(database, now)) {
    if (cleared >= limit) break;
    // The full condition again, in the write itself: a room that changed meanwhile is left alone.
    const { modifiedCount } = await database.collection(LINK_COLLECTION).updateOne({ hash: channel, ...expiredInvitation(now) }, { $set: { expired: true } });
    if (modifiedCount === 1 && await clearClosedRoom(database, channel)) cleared += 1;
  }
  return cleared;
};

/** Rooms closed before closing cleared them, and rooms both people have left. */
const closedWithOwners = { $or: [{ deleted: true }, { expired: true }], routingOwners: { $exists: true } };
const leftByBoth = { deleted: { $ne: true }, expired: { $ne: true }, routingOwners: { $size: 2, $not: { $elemMatch: { state: { $ne: 'revoked' } } } } };
export const closeIfLeftByBoth = async (database: Db, channel: string): Promise<boolean> => {
  const { modifiedCount } = await database.collection(LINK_COLLECTION).updateOne({ hash: channel, ...leftByBoth }, { $set: { deleted: true } });
  return modifiedCount === 1 && clearClosedRoom(database, channel);
};
const clearClosedRooms = async (database: Db): Promise<number> => {
  const rooms = database.collection<Room>(LINK_COLLECTION);
  let cleared = 0;
  for (const { hash } of await rooms.find(closedWithOwners, { projection: { hash: 1 } }).limit(CLEANUP_BATCH).toArray()) if (await clearClosedRoom(database, hash)) cleared += 1;
  for (const { hash } of await rooms.find(leftByBoth, { projection: { hash: 1 } }).limit(CLEANUP_BATCH).toArray()) if (await closeIfLeftByBoth(database, hash)) cleared += 1;
  return cleared;
};

/** Fields older removals still carry; `removedOwnerRecord` no longer writes them. */
const UNREAD_AFTER_REMOVAL = ['establishedAt', 'deviceEpoch', 'generation', 'identityReference', 'verificationKeyReference'];
const untrimmedRemoval = { deleted: { $ne: true }, expired: { $ne: true }, routingOwners: { $elemMatch: { state: 'revoked', $or: UNREAD_AFTER_REMOVAL.map((field) => ({ [field]: { $exists: true } })) } } };
/** One atomic update per room; the owner who still has the chat is written back unchanged. */
const trimRemovals = async (database: Db): Promise<number> => (await database.collection(LINK_COLLECTION).updateMany(untrimmedRemoval, [{ $set: { routingOwners: { $map: {
  input: '$routingOwners', as: 'owner', in: { $cond: [{ $eq: ['$$owner.state', 'revoked'] },
    { $arrayToObject: { $filter: { input: { $objectToArray: '$$owner' }, as: 'field', cond: { $not: [{ $in: ['$$field.k', UNREAD_AFTER_REMOVAL] }] } } } }, '$$owner'] },
} } } }])).modifiedCount;

export type RoomCleanupCount = { expiredInvitations: number; closedRooms: number; removedContacts: number };
/** Dry run: how many rows `runRoomCleanup` would change now. Reads only, and returns numbers only. */
export const countRoomCleanup = async (database: Db, now = Date.now()): Promise<RoomCleanupCount> => {
  let invitations = 0;
  for await (const _channel of expiredInvitations(database, now)) invitations += 1;
  const rooms = database.collection(LINK_COLLECTION);
  return { expiredInvitations: invitations, closedRooms: await rooms.countDocuments(closedWithOwners) + await rooms.countDocuments(leftByBoth),
    removedContacts: await rooms.countDocuments({ $and: [untrimmedRemoval, { $nor: [leftByBoth] }] }) };
};
export const runRoomCleanup = async (database: Db, now = Date.now()): Promise<RoomCleanupCount> => ({
  expiredInvitations: await clearExpiredInvitations(database, now),
  closedRooms: await clearClosedRooms(database),
  removedContacts: await trimRemovals(database),
});

export const roomCleanupEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.K3NCRYPT_ROOM_CLEANUP === 'on' && !maintenanceModeEnabled();

/**
 * Off unless K3NCRYPT_ROOM_CLEANUP is exactly "on", because it changes rows that already exist: look at the numbers from
 * scripts/roomCleanupCount.ts first. Runs 10 minutes after start, then every 6 hours. Logs totals only, never ids.
 */
export const startRoomCleanup = (database: Db, env: NodeJS.ProcessEnv = process.env): (() => void) => {
  if (env.K3NCRYPT_ROOM_CLEANUP !== 'on') return () => undefined;
  let stopped = false; let timer: ReturnType<typeof setTimeout>;
  const schedule = (delay: number): void => {
    timer = setTimeout(() => {
      void (async () => {
        if (roomCleanupEnabled(env)) operationalLog('info', 'room_cleanup', await runRoomCleanup(database));
      })().catch(() => operationalLog('error', 'room_cleanup_failed')).finally(() => { if (!stopped) schedule(CLEANUP_INTERVAL_MS); });
    }, delay);
    timer.unref();
  };
  schedule(CLEANUP_FIRST_RUN_MS);
  return () => { stopped = true; clearTimeout(timer); };
};
