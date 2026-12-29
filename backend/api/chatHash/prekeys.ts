import { authorizeCurrentRouting, routingOwnershipStore } from '../../security/routingOwnership';
import express from 'express';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import db from '../../db';
import { PREKEY_COLLECTION } from '../../db/const';
import asyncHandler from '../../middleware/asyncHandler';
import { controlRateLimit, createControlRateLimit } from '../../middleware/controlRateLimit';
import { authorizeRoomControl, isValidControlCapability, isValidRoomId, readControlCapability } from '../../security/controlCapability';

const router = express.Router({ mergeParams: true });
// Read-only pin checks happen for every protected-file chunk. Keep the burst bounded
// and match the existing aggregate API refill budget; mutation limits stay stricter.
export const prekeyReadRateLimit = createControlRateLimit(20, 2);
const MAX_BUNDLE_BYTES = 32 * 1024;
const MAX_KEYS = 100;
export const PREKEY_BUNDLE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const BASE64_KEY = /^[A-Za-z0-9_-]{43}$/;
const ADDRESS = /^[0-9a-f-]{36}$/i;
const RENEWAL_PROOF = /^[A-Za-z0-9_-]{43}$/;
const RENEWAL_HEADER = 'X-K3ncrypt-Prekey-Renewal';

const proofHash = (proof: string): string => createHash('sha256').update(`k3ncrypt-prekey-renewal-v1\0${proof}`).digest('hex');
const proofMatches = (proof: unknown, expected: unknown): boolean => {
  if (typeof proof !== 'string' || !RENEWAL_PROOF.test(proof) || typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected)) return false;
  const actualBytes = Buffer.from(proofHash(proof), 'hex');
  const expectedBytes = Buffer.from(expected, 'hex');
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
};

const exactKeys = (value: Record<string, unknown>, expected: string[]): boolean =>
  Object.keys(value).sort().join('\0') === [...expected].sort().join('\0');

const validKey = (value: unknown): value is string => typeof value === 'string' && BASE64_KEY.test(value);

export const validBundle = (value: unknown): boolean => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (JSON.stringify(value).length > MAX_BUNDLE_BYTES) return false;
  const bundle = value as Record<string, unknown>;
  if (!exactKeys(bundle, ['fallbackKey', 'identity', 'oneTimeKeys', 'protocol', 'version']) &&
      !exactKeys(bundle, ['identity', 'oneTimeKeys', 'protocol', 'version'])) return false;
  if (bundle.version !== 1 || bundle.protocol !== 'vodozemac-olm-v1' || !Array.isArray(bundle.oneTimeKeys) || bundle.oneTimeKeys.length > MAX_KEYS) return false;
  const identity = bundle.identity as Record<string, unknown>;
  if (!identity || !exactKeys(identity, ['curve25519', 'ed25519']) || !validKey(identity.curve25519) || !validKey(identity.ed25519)) return false;
  const ids = new Set<string>();
  for (const item of bundle.oneTimeKeys) {
    if (!item || typeof item !== 'object' || !exactKeys(item as Record<string, unknown>, ['id', 'key'])) return false;
    const key = item as Record<string, unknown>;
    if (typeof key.id !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(key.id) || !validKey(key.key) || ids.has(key.id)) return false;
    ids.add(key.id);
  }
  if (bundle.fallbackKey !== undefined) {
    const fallback = bundle.fallbackKey as Record<string, unknown>;
    if (!fallback || !exactKeys(fallback, ['id', 'key']) || typeof fallback.id !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(fallback.id) || !validKey(fallback.key) || ids.has(fallback.id)) return false;
  }
  return true;
};

const authorize = async (channel: unknown, capability: string | undefined): Promise<boolean> => {
  if (!isValidRoomId(channel) || !isValidControlCapability(capability)) return false;
  const room = await authorizeRoomControl(channel, capability);
  return !!room && !room.deleted && !room.expired;
};

const expiredInvitation = async (channel: unknown, capability: string | undefined): Promise<boolean> => {
  if (!isValidRoomId(channel) || !isValidControlCapability(capability)) return false;
  const room = await authorizeRoomControl(channel, capability);
  return !!room && room.expired && !room.deleted;
};

const ready = (): boolean => db.prekeyStorageReady();

router.post('/', controlRateLimit, asyncHandler(async (req, res) => {
  if (!ready()) return res.status(503).send({ error: 'Modern pre-key storage is unavailable' });
  db.cleanupExpiredPrekeyBundles();
  const channel = req.params.channel;
  const capability = readControlCapability(req);
  if (!await authorize(channel, capability) || !validBundle(req.body)) {
    // K3-802: a cleared invitation answers like any expired one, and only to a holder of the room capability.
    if (await expiredInvitation(channel, capability)) return res.status(410).send({ error: 'Invitation expired or already accepted' });
    return res.status(400).send({ error: 'Invalid pre-key bundle' });
  }
  if (!await db.reserveInvitationPublication(channel)) return res.status(410).send({ error: 'Invitation expired or already accepted' });
  const address = randomUUID();
  const renewalProof = randomBytes(32).toString('base64url');
  await db.insertInDb({ channel, address, bundle: req.body, renewalProofHash: proofHash(renewalProof), createdAt: new Date(), expiresAt: new Date(Date.now() + PREKEY_BUNDLE_TTL_MS) }, PREKEY_COLLECTION);
  return res.status(201).send({ address, renewalProof });
}));

router.get('/:address', prekeyReadRateLimit, asyncHandler(async (req, res) => {
  if (!ready()) return res.status(503).send({ error: 'Modern pre-key storage is unavailable' });
  db.cleanupExpiredPrekeyBundles();
  const { channel, address } = req.params;
  const capability = readControlCapability(req);
  if (!ADDRESS.test(address) || !await authorize(channel, capability)) return res.status(404).send({ error: 'Pre-key bundle unavailable' });
  const record = await db.findOneFromDB<{ bundle: unknown; expiresAt: Date }>({ channel, address }, PREKEY_COLLECTION);
  return record && record.expiresAt instanceof Date && record.expiresAt.getTime() > Date.now()
    ? res.send(record.bundle) : res.status(404).send({ error: 'Pre-key bundle unavailable' });
}));

router.post('/:address/renew', controlRateLimit, asyncHandler(async (req, res) => {
  if (!ready()) return res.status(503).send({ error: 'Modern pre-key storage is unavailable' });
  db.cleanupExpiredPrekeyBundles();
  const { channel, address } = req.params;
  const capability = readControlCapability(req);
  if (!ADDRESS.test(address) || !await authorize(channel, capability) || !validBundle(req.body)) return res.status(404).send({ error: 'Pre-key bundle unavailable' });
  const existing = await db.findOneFromDB<{ bundle: { identity: unknown }; renewalProofHash: string; expiresAt?: Date }>({ channel, address }, PREKEY_COLLECTION);
  const renewalProof = req.get(RENEWAL_HEADER);
  const ownerRoom = await routingOwnershipStore()?.room(channel);
  // An existing tombstone/owner always overrides temporary material; legacy renew never recreates expired material.
  if (ownerRoom?.routingOwners?.some(owner => owner.address === address) &&
      (!await authorizeCurrentRouting(channel, address, renewalProof) || !existing?.expiresAt || existing.expiresAt.getTime() <= Date.now())) {
    return res.status(403).send({ error: 'Authenticated routing renewal required' });
  }
  const existingIdentity = existing?.bundle.identity as { curve25519?: unknown; ed25519?: unknown } | undefined;
  const nextIdentity = (req.body as { identity?: { curve25519?: unknown; ed25519?: unknown } }).identity;
  if (!existing || !proofMatches(renewalProof, existing.renewalProofHash) || !existingIdentity || !nextIdentity ||
      existingIdentity.curve25519 !== nextIdentity.curve25519 || existingIdentity.ed25519 !== nextIdentity.ed25519) {
    return res.status(403).send({ error: 'Pre-key renewal rejected' });
  }
  await db.updateOneFromDb({ channel, address }, { bundle: req.body, createdAt: new Date(), expiresAt: new Date(Date.now() + PREKEY_BUNDLE_TTL_MS) }, PREKEY_COLLECTION);
  return res.status(200).send({ status: 'renewed' });
}));

router.post('/:address/claim', controlRateLimit, asyncHandler(async (req, res) => {
  if (!ready()) return res.status(503).send({ error: 'Modern pre-key storage is unavailable' });
  db.cleanupExpiredPrekeyBundles();
  const { channel, address } = req.params;
  const capability = readControlCapability(req);
  const keyId = req.body?.keyId;
  if (!ADDRESS.test(address) || typeof keyId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(keyId) || !await authorize(channel, capability)) {
    return res.status(404).send({ error: 'Pre-key unavailable' });
  }
  const claimed = await db.claimOneTimeKey<{ id: string; key: string }>({ channel, address }, keyId, PREKEY_COLLECTION);
  return claimed ? res.send(claimed) : res.status(409).send({ error: 'Pre-key unavailable' });
}));

export default router;
