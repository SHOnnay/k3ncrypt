import type { Db } from 'mongodb';
import { LINK_COLLECTION, PREKEY_COLLECTION } from '../db/const';
import { withdrawWakeRoute } from '../push/authenticatedWakeRoutes';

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
