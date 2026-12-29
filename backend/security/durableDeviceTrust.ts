import type { Collection, Db } from 'mongodb';
import { muxRelayEnabled } from './muxFeatureGate';
import { STORAGE_CAPS } from '../db/storageCaps';
import type { DeviceLifecycleRecord } from './deviceTrust';
import { randomUUID, createHmac, timingSafeEqual } from 'crypto';
import type { BootstrapRequest, EnrollmentEvent, DeviceProofRequest, DeviceResourceContext } from '../../service/src/devices/trustProtocol';
import type { SignedLifecycleEvent } from './lifecycleEvent';
import { LIFECYCLE_CLOCK_SKEW_MS, verifyBootstrapSignature, verifyDeviceControlSignature, verifyLifecycleEvent } from './lifecycleEvent';

const deviceOperations = new Set<import('./deviceTrust').DeviceOperation>(['relay:connect', 'relay:subscribe', 'relay:message', 'relay:signal', 'attachment:create', 'attachment:write', 'attachment:read', 'attachment:delete', 'private-network:relay', 'bridge:authorize', 'device-control']);
const PROOF_REQUEST_CLOCK_SKEW_MS = 5_000;
/** An abandoned or revoked device frees its place after this time. */
const DEVICE_PLACE_MS = 30 * 24 * 60 * 60_000;

type BootstrapResult = { accountIdentityReference: string; deviceId: string; deviceIdentityReference: string; trustEpoch: number };
export class DeviceLimitError extends Error { constructor() { super('DEVICE_LIMIT'); } }
/** Accounts with an enrollment being written: one at a time, so parallel requests cannot pass the device limit. */
const enrolling = new Set<string>();
export type ConsumedProofRecord = { proofId: string; deviceId: string; expiresAt: Date; consumedAt: Date };

/** Mongo persistence for public lifecycle metadata and one-time proof claims. */
export class MongoDeviceTrustStore {
  private readonly devices: Collection<DeviceLifecycleRecord>;
  private readonly proofs: Collection<ConsumedProofRecord>;
  private readonly identities: Collection<{ deviceId: string; accountIdentityReference: string; createdAt: Date }>;
  constructor(database: Db) { this.devices = database.collection<DeviceLifecycleRecord>('device_lifecycle'); this.proofs = database.collection<ConsumedProofRecord>('device_proof_nonces'); this.identities = database.collection('device_identity_registry'); }
  async read(accountIdentityReference: string, deviceId: string): Promise<DeviceLifecycleRecord | undefined> { return (await this.devices.findOne({ accountIdentityReference, deviceId })) ?? undefined; }
  async readAnyDevice(deviceId: string): Promise<DeviceLifecycleRecord | undefined> { return (await this.devices.findOne({ deviceId })) ?? undefined; }
  async upsert(record: DeviceLifecycleRecord, expectedEpoch?: number): Promise<boolean> {
    const filter: Record<string, unknown> = { accountIdentityReference: record.accountIdentityReference, deviceId: record.deviceId };
    if (expectedEpoch !== undefined) filter.trustEpoch = expectedEpoch;
    // `createdAt` is part of the record and is already included in `$set`.
    // Repeating it in `$setOnInsert` causes MongoDB path-conflict errors.
    const result = await this.devices.updateOne(filter, { $set: record }, { upsert: expectedEpoch === undefined });
    return result.matchedCount === 1 || result.upsertedCount === 1;
  }
  async consume(proofId: string, deviceId: string, expiresAt: number): Promise<boolean> {
    if (expiresAt <= Date.now()) return false;
    try { await this.proofs.insertOne({ proofId, deviceId, expiresAt: new Date(expiresAt), consumedAt: new Date() }); return true; } catch { return false; }
  }
  async release(proofId: string, deviceId: string): Promise<void> { await this.proofs.deleteOne({ proofId, deviceId }); }
  /** Globally reserves an immutable device identifier through the unique registry index. */
  async reserveDeviceId(deviceId: string, accountIdentityReference: string): Promise<boolean> {
    try { await this.identities.insertOne({ deviceId, accountIdentityReference, createdAt: new Date() }); return true; }
    catch { return false; }
  }
  async bindReservedDeviceId(deviceId: string, accountIdentityReference: string): Promise<boolean> {
    const result = await this.identities.updateOne({ deviceId, accountIdentityReference: 'bootstrap-pending' }, { $set: { accountIdentityReference } });
    return result.matchedCount === 1;
  }
  /** Places an account uses: active devices, plus every device record made since `since`, whatever became of it. */
  async devicesHeld(accountIdentityReference: string, since: number): Promise<number> {
    return this.devices.countDocuments({ accountIdentityReference, $or: [{ state: 'active' }, { createdAt: { $gt: since } }] });
  }
  /** Creation times of the accounts (not of devices linked to them later) that are newer than `since`. */
  async accountsCreatedSince(since: number): Promise<number[]> {
    const rows = await this.devices.aggregate<{ first: number }>([
      { $group: { _id: '$accountIdentityReference', first: { $min: '$createdAt' } } }, { $match: { first: { $gt: since } } }, { $project: { _id: 0, first: 1 } },
    ], { maxTimeMS: 5_000 }).toArray();
    return rows.map((row) => row.first);
  }
  async releaseDeviceId(deviceId: string, accountIdentityReference: string): Promise<void> { await this.identities.deleteOne({ deviceId, accountIdentityReference }); }
}

/** Durable authority: only a verified Ed25519 control event can mutate lifecycle state. */
export class DurableDeviceTrustAuthority {
  constructor(private readonly store: MongoDeviceTrustStore, private readonly secret: string, private readonly now: () => number = Date.now) { if (secret.length < 32) throw new Error('Device trust proof secret is unavailable.'); }
  private sign(value: object): string { return createHmac('sha256', this.secret).update(`k3ncrypt-device-proof-v1\0${JSON.stringify(value)}`).digest('base64url'); }
  accountsCreatedSince(since: number): Promise<number[]> { return this.store.accountsCreatedSince(since); }
  /** `admit` wraps the writes only: it sees no request that fails a check, and may refuse before anything is stored. */
  async bootstrap(request: BootstrapRequest, admit: <T>(create: () => Promise<T>) => Promise<T> = (create) => create()): Promise<BootstrapResult> {
    const now = this.now();
    if (request.version !== 1 || !/^[0-9a-f-]{36}$/i.test(request.requestId) || !/^[0-9a-f-]{36}$/i.test(request.deviceId) || !request.deviceIdentityReference || request.fingerprint !== request.deviceIdentityReference || !/^[A-Za-z0-9_-]{43}$/.test(request.verificationKey) || !/^[A-Za-z0-9_-]{16,128}$/.test(request.nonce) || request.createdAt > now + LIFECYCLE_CLOCK_SKEW_MS || request.expiresAt <= now || request.expiresAt - request.createdAt > 5 * 60_000 || !verifyBootstrapSignature(request, request.verificationKey)) throw new Error('Initial device bootstrap rejected.');
    if (await this.store.readAnyDevice(request.deviceId)) throw new Error('Initial device bootstrap rejected.');
    return admit(() => this.createAccount(request, now));
  }
  private async createAccount(request: BootstrapRequest, now: number): Promise<BootstrapResult> {
    if (!await this.store.reserveDeviceId(request.deviceId, 'bootstrap-pending')) throw new Error('Initial device bootstrap rejected.');
    const accountIdentityReference = `account-${randomUUID()}`; const createdAt = now;
    const record: DeviceLifecycleRecord = { accountIdentityReference, deviceId: request.deviceId, deviceIdentityReference: request.deviceIdentityReference, verificationKeyReference: request.verificationKey, state: 'active', trustEpoch: 1, createdAt, lastTrustUpdate: createdAt };
    if (!await this.store.upsert(record)) { await this.store.releaseDeviceId(request.deviceId, 'bootstrap-pending'); throw new Error('Initial device bootstrap rejected.'); }
    // Bind the reservation without releasing uniqueness between the two writes.
    if (!await this.store.bindReservedDeviceId(request.deviceId, accountIdentityReference) || !await this.store.consume(request.requestId, request.deviceId, request.expiresAt)) throw new Error('Initial device bootstrap rejected.');
    return { accountIdentityReference, deviceId: request.deviceId, deviceIdentityReference: request.deviceIdentityReference, trustEpoch: 1 };
  }
  async enroll(event: EnrollmentEvent, issuerProof: import('./deviceTrust').DeviceAuthorizationProof): Promise<DeviceLifecycleRecord> {
    const now = this.now(); const target = await this.store.read(event.accountIdentityReference, event.targetDeviceId);
    const issuer = await this.store.read(event.accountIdentityReference, event.issuerDeviceId);
    const issuerKey = issuer?.verificationKeyReference;
    if (target || !issuer || issuer.state !== 'active' || !issuerKey || event.expiresAt <= now || event.createdAt > now + LIFECYCLE_CLOCK_SKEW_MS ||
      event.issuerDeviceId === event.targetDeviceId || event.issuerEpoch !== issuer.trustEpoch ||
      event.issuerIdentityReference !== issuer.deviceIdentityReference || !event.targetFingerprint ||
      !verifyDeviceControlSignature(event, issuerKey)) throw new Error('Lifecycle enrollment rejected.');
    const verified = await this.verify(issuerProof, 'device-control');
    if (verified.accountIdentityReference !== event.accountIdentityReference || verified.deviceId !== event.issuerDeviceId || verified.deviceIdentityReference !== event.issuerIdentityReference || verified.trustEpoch !== event.issuerEpoch) throw new Error('Lifecycle enrollment rejected.');
    if (enrolling.has(event.accountIdentityReference)) throw new Error('Lifecycle enrollment conflict.');
    enrolling.add(event.accountIdentityReference);
    try {
      if (await this.store.devicesHeld(event.accountIdentityReference, now - DEVICE_PLACE_MS) >= STORAGE_CAPS.devicesPerAccount) throw new DeviceLimitError();
      return await this.writeEnrollment(event, now);
    } finally { enrolling.delete(event.accountIdentityReference); }
  }
  private async writeEnrollment(event: EnrollmentEvent, now: number): Promise<DeviceLifecycleRecord> {
    if (!await this.store.reserveDeviceId(event.targetDeviceId, event.accountIdentityReference)) throw new Error('Lifecycle enrollment rejected.');
    const record: DeviceLifecycleRecord = { accountIdentityReference: event.accountIdentityReference, deviceId: event.targetDeviceId, deviceIdentityReference: event.targetIdentityReference, verificationKeyReference: event.targetVerificationKey, state: 'pending', trustEpoch: event.issuerEpoch + 1, createdAt: now, lastTrustUpdate: now };
    if (!await this.store.upsert(record)) { await this.store.releaseDeviceId(event.targetDeviceId, event.accountIdentityReference); throw new Error('Lifecycle enrollment conflict.'); }
    // State first makes a retry idempotently fail on the existing target even
    // if the process dies before the replay marker is recorded.
    if (!await this.store.consume(event.eventId, event.issuerDeviceId, event.expiresAt)) throw new Error('Lifecycle enrollment replay protection unavailable.');
    return record;
  }
  /** The enrolled device activates itself after local confirmation. Its durable epoch must advance exactly once. */
  async activate(event: SignedLifecycleEvent): Promise<DeviceLifecycleRecord> {
    const now = this.now(); const target = await this.store.read(event.accountIdentityReference, event.targetDeviceId);
    if (!target || target.state !== 'pending' || event.operation !== 'activate' || event.issuerDeviceId !== target.deviceId || event.issuerIdentityReference !== target.deviceIdentityReference || event.targetIdentityReference !== target.deviceIdentityReference || event.previousEpoch !== target.trustEpoch || event.nextEpoch !== target.trustEpoch + 1 || !verifyLifecycleEvent(event, target.verificationKeyReference, now)) throw new Error('Lifecycle activation rejected.');
    const next: DeviceLifecycleRecord = { ...target, state: 'active', trustEpoch: event.nextEpoch, lastTrustUpdate: now };
    if (!await this.store.upsert(next, target.trustEpoch)) throw new Error('Lifecycle activation conflict.');
    if (!await this.store.consume(event.eventId, target.deviceId, event.expiresAt)) throw new Error('Lifecycle activation replay protection unavailable.');
    return next;
  }
  async update(event: SignedLifecycleEvent, issuerProof: import('./deviceTrust').DeviceAuthorizationProof): Promise<DeviceLifecycleRecord> {
    const now = this.now(); const issuer = await this.store.read(event.accountIdentityReference, event.issuerDeviceId); const target = await this.store.read(event.accountIdentityReference, event.targetDeviceId);
    if (!issuer || !target || issuer.state !== 'active' || target.state !== 'active' || event.issuerDeviceId === event.targetDeviceId || event.operation !== 'revoke' || issuer.trustEpoch !== event.previousEpoch || event.nextEpoch !== event.previousEpoch + 1 || !verifyLifecycleEvent(event, issuer.verificationKeyReference, now)) throw new Error('Lifecycle update rejected.');
    const verified = await this.verify(issuerProof, 'device-control');
    if (verified.accountIdentityReference !== event.accountIdentityReference || verified.deviceId !== event.issuerDeviceId || verified.trustEpoch !== event.previousEpoch) throw new Error('Lifecycle update rejected.');
    // Device epochs are per-device after enrollment. Advance the target from
    // its own current epoch so every outstanding target proof is invalidated.
    const next: DeviceLifecycleRecord = { ...target, state: 'revoked', trustEpoch: target.trustEpoch + 1, lastTrustUpdate: now, revokedAt: now };
    if (!await this.store.upsert(next, target.trustEpoch)) throw new Error('Lifecycle update conflict.');
    if (!await this.store.consume(event.eventId, event.issuerDeviceId, event.expiresAt)) throw new Error('Lifecycle update replay protection unavailable.');
    return next;
  }
  async issue(request: DeviceProofRequest): Promise<import('./deviceTrust').DeviceAuthorizationProof> {
    if ((request.operation === 'relay:connect' || request.operation === 'relay:subscribe') && !muxRelayEnabled()) throw new Error('Device proof request rejected.');
    const now = this.now();
    // Proof requests use client wall clocks. Permit a small positive skew while
    // still requiring that the request has not expired at server receipt.
    const record = await this.store.read(request.accountIdentityReference, request.deviceId);
    const maxLifetime = request.operation === 'relay:subscribe' ? 5 * 60_000 : 30_000;
    const validMuxResource = request.operation === 'relay:connect'
      ? !!request.resource && Object.keys(request.resource).sort().join(',') === 'connectionGeneration' && /^[A-Za-z0-9_-]{1,128}$/.test(request.resource.connectionGeneration ?? '')
      : request.operation === 'relay:subscribe'
        ? !!request.resource && Object.keys(request.resource).sort().join(',') === 'connectionGeneration,conversationId,peerRoutingAddress,routingAddress' &&
          /^[A-Za-z0-9_-]{1,128}$/.test(request.resource.connectionGeneration ?? '') &&
          /^[0-9a-f-]{36}$/i.test(request.resource.conversationId ?? '') && /^[0-9a-f-]{36}$/i.test(request.resource.routingAddress ?? '') &&
          /^[0-9a-f-]{36}$/i.test(request.resource.peerRoutingAddress ?? '')
        : true;
    if (!record || record.state !== 'active' || !deviceOperations.has(request.operation as import('./deviceTrust').DeviceOperation) || record.deviceIdentityReference !== request.deviceIdentityReference || record.trustEpoch !== request.epoch || !validMuxResource || request.expiresAt <= now || request.expiresAt - request.createdAt > maxLifetime || request.createdAt > now + PROOF_REQUEST_CLOCK_SKEW_MS || !verifyDeviceControlSignature(request, record.verificationKeyReference) || !await this.store.consume(request.requestId, request.deviceId, request.expiresAt) || !await this.store.consume(request.nonce, request.deviceId, request.expiresAt)) throw new Error('Device proof request rejected.');
    const unsigned = { version: 1 as const, proofId: randomUUID(), accountIdentityReference: request.accountIdentityReference, deviceId: request.deviceId, deviceIdentityReference: request.deviceIdentityReference, operation: request.operation as import('./deviceTrust').DeviceOperation, trustEpoch: request.epoch, nonce: request.nonce, ...(request.resource ? { resource: request.resource } : {}), issuedAt: now, expiresAt: Math.min(request.expiresAt, now + maxLifetime) };
    return { ...unsigned, signature: this.sign(unsigned) };
  }
  async verify(proof: import('./deviceTrust').DeviceAuthorizationProof, expectedOperation: import('./deviceTrust').DeviceOperation, expectedResource?: DeviceResourceContext): Promise<DeviceLifecycleRecord> {
    if ((expectedOperation === 'relay:connect' || expectedOperation === 'relay:subscribe') && !muxRelayEnabled()) throw new Error('Device proof rejected.');
    const { signature, ...unsigned } = proof ?? {} as import('./deviceTrust').DeviceAuthorizationProof;
    const actual = Buffer.from(signature ?? ''); const expected = Buffer.from(this.sign(unsigned));
    if (!proof || proof.operation !== expectedOperation || proof.expiresAt <= this.now() || actual.length !== expected.length || !timingSafeEqual(actual, expected) || (expectedResource && JSON.stringify(proof.resource ?? {}) !== JSON.stringify(expectedResource))) throw new Error('Device proof rejected.');
    // One round trip: the record read and the one-time consume run together. Consuming the id of a proof that is then
    // refused is harmless (it is single-use anyway); every check below still has to pass.
    const [record, consumed] = await Promise.all([
      this.store.read(proof.accountIdentityReference, proof.deviceId),
      this.store.consume(proof.proofId, proof.deviceId, proof.expiresAt),
    ]);
    if (!record || record.state !== 'active' || record.deviceIdentityReference !== proof.deviceIdentityReference || record.trustEpoch !== proof.trustEpoch || !consumed) throw new Error('Device proof rejected.');
    return record;
  }
}

export const durableDeviceTrustAuthority = (database: Db | undefined): DurableDeviceTrustAuthority | undefined => {
  const secret = process.env.K3NCRYPT_DEVICE_TRUST_PROOF_SECRET;
  return database && secret ? new DurableDeviceTrustAuthority(new MongoDeviceTrustStore(database), secret) : undefined;
};
