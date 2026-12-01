import { createHash, randomUUID, timingSafeEqual } from 'crypto';
import type { Db } from 'mongodb';
import { MongoDeviceTrustStore } from '../security/durableDeviceTrust';
import type { PushRow } from './privateWake';
import { ownerKey, PUSH_ROUTES, routeKey, type RouteDocument } from './durableWakeStore';
import { durableRoutingEnabled, hasOwnerRecord, readCurrentOwner } from '../security/routingOwnership';

export type AdmittedWakeRoute = { account: string; device: string; epoch: number; room: string; address: string; control: string; routingProof: string; current: () => boolean };
const equalHash = (actual: string, expected: unknown): boolean => typeof expected === 'string' && /^[a-f0-9]{64}$/.test(expected) && timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
const hash = (value: string): string => createHash('sha256').update(value).digest('hex');

/** Called ONLY after existing authenticated room admission. This pointer never authorizes a relay operation. */
export type RouteRejectReason = 'not-current' | 'device-inactive' | 'epoch-mismatch' | 'no-registration' | 'room-missing' | 'room-closed' |
  'control-mismatch' | 'no-prekey' | 'routing-proof-mismatch' | 'prekey-identity-invalid' | 'verification-key-mismatch' | 'fingerprint-mismatch' |
  'route-limit' | 'concurrent-update' | 'trust-changed' | 'owner-inactive' | 'owner-other-device';

/**
 * A wake route pointer is refreshed on every join. Its 30-day cap is enforced by the route collection's validator, which
 * `wakeSchemaReady` compares exactly; raising it needs an FCM-off schema migration. Ownership itself has no expiry.
 */
export const WAKE_ROUTE_LIFETIME_MS = 30 * 24 * 60 * 60_000;

/** `onReject` receives a fixed reason code only (no ids) so a silently missing wake route can be diagnosed from relay logs. */
export async function captureAdmittedWakeRoute(db: Db, input: AdmittedWakeRoute, onReject: (reason: RouteRejectReason) => void = () => {}): Promise<boolean> {
  const reject = (reason: RouteRejectReason): false => { onReject(reason); return false; };
  if (!input.current()) return reject('not-current');
  const now = Date.now(); const trust = new MongoDeviceTrustStore(db);
  const device = await trust.read(input.account, input.device);
  if (!device || device.state !== 'active') return reject('device-inactive');
  if (device.trustEpoch !== input.epoch) return reject('epoch-mismatch');
  const registration = await db.collection<PushRow>('device_push_tokens_v1').findOne({ accountIdentityReference: input.account, deviceId: input.device, trustEpoch: input.epoch, deviceIdentityReference: device.deviceIdentityReference, registrationVersion: { $exists: true } });
  if (!registration) return reject('no-registration');
  const room = await db.collection('links').findOne({ hash: input.room });
  if (!room) return reject('room-missing');
  if (room.deleted || room.expired) return reject('room-closed');
  if (!equalHash(hash(input.control), room.controlCapabilityHash)) return reject('control-mismatch');
  let fingerprint: string;
  if (await hasOwnerRecord(db, input.room, input.address)) {
    // Same switch as admission: with durable routing off, owned rooms admit nobody, so they get no wake route either.
    if (!durableRoutingEnabled()) return reject('owner-inactive');
    // Durable ownership (B11): bound to the proven device, independent of pre-key publication expiry. A tombstone
    // (removed contact) or an owner on another or revoked device never yields a route.
    const owner = await readCurrentOwner(db, input.room, input.address);
    if (!owner) return reject('owner-inactive');
    if (owner.accountIdentityReference !== input.account || owner.deviceId !== input.device || owner.deviceEpoch !== device.trustEpoch) return reject('owner-other-device');
    if (!equalHash(hash(`k3ncrypt-prekey-renewal-v1\0${input.routingProof}`), owner.renewalProofHash)) return reject('routing-proof-mismatch');
    fingerprint = owner.identityReference;
  } else {
    // Never-owned room: only a live publication with this device's identity counts (joins adopt ownership from it).
    const publication = await db.collection('prekey_bundles').findOne({ channel: input.room, address: input.address, expiresAt: { $gt: new Date(now) } });
    const identity = publication?.bundle?.identity as { curve25519?: string; ed25519?: string } | undefined;
    if (!publication) return reject('no-prekey');
    if (!equalHash(hash(`k3ncrypt-prekey-renewal-v1\0${input.routingProof}`), publication.renewalProofHash)) return reject('routing-proof-mismatch');
    if (!identity || !/^[A-Za-z0-9_-]{43}$/.test(identity.curve25519 ?? '')) return reject('prekey-identity-invalid');
    if (identity.ed25519 !== device.verificationKeyReference) return reject('verification-key-mismatch');
    const digest = createHash('sha256').update(`k3ncrypt:vodozemac-identity:v1\0${identity.curve25519}\0${identity.ed25519}`).digest('base64url').toUpperCase();
    fingerprint = `K3 ${digest.match(/.{1,4}/g)!.join(' ')}`;
  }
  if (fingerprint !== device.deviceIdentityReference) return reject('fingerprint-mismatch');
  if (!input.current()) return reject('not-current');
  const id = ownerKey(input.account, input.device); const rows = db.collection<RouteDocument>(PUSH_ROUTES);
  const previous = await rows.findOne({ _id: id });
  const routes = previous?.trustEpoch === device.trustEpoch && previous.deviceIdentityReference === fingerprint ? previous.routes.filter((route) => route.validUntil.getTime() > now) : [];
  const key = routeKey(input.room, input.address);
  if (!routes.some((route) => route.key === key) && routes.length >= 32) return reject('route-limit');
  const next = routes.filter((route) => route.key !== key);
  next.push({ key, room: input.room, routingAddress: input.address, identityReference: fingerprint, verifiedAt: new Date(now), validUntil: new Date(now + WAKE_ROUTE_LIFETIME_MS) });
  const revision = randomUUID();
  const doc: RouteDocument = { _id: id, accountIdentityReference: input.account, deviceId: input.device, deviceIdentityReference: fingerprint, trustEpoch: device.trustEpoch, revision, routes: next, updatedAt: new Date(now), expiresAt: new Date(Math.max(...next.map((route) => route.validUntil.getTime()))) };
  const current = await trust.read(input.account, input.device);
  if (!input.current()) return reject('not-current');
  if (!current || current.state !== 'active' || current.trustEpoch !== device.trustEpoch || current.deviceIdentityReference !== fingerprint) return reject('trust-changed');
  if (previous) {
    if (!(await rows.replaceOne({ _id: id, revision: previous.revision }, doc)).modifiedCount) return reject('concurrent-update');
  } else { await rows.insertOne(doc); }
  // A concurrent revocation may leave an inert old pointer, never valid notification authority.
  return true;
}

/**
 * A participant who removes a contact withdraws the wake route for (room, its own address). Authority is exactly what created the route:
 * the room control capability plus the routing proof of that address. Returns false when it cannot be proven (for example the
 * pre-key publication has already expired, in which case the route no longer authorises a call wake anyway).
 * Re-joining the room later captures a fresh route, so restoring a contact restores wakes.
 */
export async function revokeWakeRoute(db: Db, input: { room: string; address: string; control: string; routingProof: string }): Promise<boolean> {
  const room = await db.collection('links').findOne({ hash: input.room });
  if (!room || !equalHash(hash(input.control), room.controlCapabilityHash)) return false;
  // The owner record (active or tombstone) carries the routing proof hash durably; a never-owned room falls back to its publication.
  const owner = (room.routingOwners as { address: string; renewalProofHash: string }[] | undefined)?.find((o) => o.address === input.address);
  const proofHash = owner?.renewalProofHash ?? (await db.collection('prekey_bundles').findOne({ channel: input.room, address: input.address }))?.renewalProofHash;
  if (!proofHash || !equalHash(hash(`k3ncrypt-prekey-renewal-v1\0${input.routingProof}`), proofHash)) return false;
  const key = routeKey(input.room, input.address);
  await db.collection<RouteDocument>(PUSH_ROUTES).updateMany({ 'routes.key': key }, { $pull: { routes: { key } }, $set: { revision: randomUUID(), updatedAt: new Date() } });
  return true;
}

/** For a caller that has ALREADY authorised the removal (the routing-revoke endpoint). Removes every device's pointer to this route. */
export async function withdrawWakeRoute(db: Db, room: string, address: string): Promise<void> {
  const key = routeKey(room, address);
  await db.collection<RouteDocument>(PUSH_ROUTES).updateMany({ 'routes.key': key }, { $pull: { routes: { key } }, $set: { revision: randomUUID(), updatedAt: new Date() } });
}

/** No prekey query here: a retained binding plus CURRENT existing authority is required. */
export async function validWakeRoute(db: Db, row: PushRow, keys: readonly string[]): Promise<boolean> {
  const doc = await db.collection<RouteDocument>(PUSH_ROUTES).findOne({ _id: ownerKey(row.accountIdentityReference, row.deviceId), trustEpoch: row.trustEpoch, deviceIdentityReference: row.deviceIdentityReference, expiresAt: { $gt: new Date() } });
  if (!doc) return false;
  for (const route of doc.routes) {
    if (!keys.includes(route.key) || route.validUntil.getTime() <= Date.now() || route.identityReference !== row.deviceIdentityReference) continue;
    if (await db.collection('links').findOne({ hash: route.room, deleted: false, expired: false })) return true;
  }
  return false;
}

export async function registrationsForRoute(db: Db, room: string, address: string): Promise<PushRow[]> {
  const key = routeKey(room, address);
  const doc = await db.collection<RouteDocument>(PUSH_ROUTES).findOne({ routes: { $elemMatch: { key, validUntil: { $gt: new Date() } } }, expiresAt: { $gt: new Date() } });
  if (!doc) return [];
  return db.collection<PushRow>('device_push_tokens_v1').find({ accountIdentityReference: doc.accountIdentityReference, deviceId: doc.deviceId, deviceIdentityReference: doc.deviceIdentityReference, trustEpoch: doc.trustEpoch, registrationVersion: { $exists: true } }).limit(1).toArray();
}
