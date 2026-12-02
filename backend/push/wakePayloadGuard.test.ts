/**
 * K3-1204 / ADR 0007 Part B: the push stays content-free. This drives the real `sendFcm` (the only place that talks to
 * Firebase) with the Firebase SDK replaced by a recorder, and checks what would leave the relay: the data block has
 * exactly the five generic keys, nothing names a sender, room or text, and there is no visible notification block.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const sent: unknown[] = [];
jest.mock('firebase-admin/app', () => ({
  getApps: () => [],
  cert: () => ({}),
  initializeApp: () => ({ name: 'k3ncrypt-private-push' }),
}));
jest.mock('firebase-admin/messaging', () => ({
  getMessaging: () => ({ send: async (message: unknown) => { sent.push(message); return 'synthetic-message-id'; } }),
}));

import { Long } from 'mongodb';
import type { Db } from 'mongodb';
import { sendFcm, wakePayload, type PushRow, type WakePayload } from './privateWake';
import { callWakePayload } from './callWake';
import { DurableWakeStore, type Slot } from './durableWakeStore';
import { WakeDispatcher } from './wakeDispatcher';

const WAKE_KEYS = ['createdAt', 'eventId', 'expiresAt', 'type', 'version'];
const saved = { ...process.env };
let dir = '';

beforeEach(() => {
  sent.splice(0);
  dir = mkdtempSync(join(tmpdir(), 'k3-wake-guard-'));
  const account = join(dir, 'synthetic-account.json');
  writeFileSync(account, JSON.stringify({ synthetic: true }));
  process.env.K3NCRYPT_FCM_ENABLED = 'true';
  process.env.K3NCRYPT_FCM_SERVICE_ACCOUNT_PATH = account;
  process.env.K3NCRYPT_FCM_PROJECT_ID = 'synthetic-project';
});
afterEach(() => {
  process.env = { ...saved };
  rmSync(dir, { recursive: true, force: true });
});

describe('content-free wake payload guard (K3-1204)', () => {
  test('the message handed to Firebase carries exactly version, type, eventId, createdAt, expiresAt', async () => {
    const now = 1_800_000_000_000;
    await sendFcm('synthetic-registration-token', wakePayload(now), 60_000, 'encrypted_activity');
    expect(sent).toHaveLength(1);
    const message = sent[0] as { data: Record<string, string>; notification?: unknown; android: Record<string, unknown> };
    expect(Object.keys(message.data).sort()).toEqual(WAKE_KEYS);
    expect(Object.keys(message).sort()).toEqual(['android', 'data', 'token']);
    expect(message.notification).toBeUndefined();
    expect(Object.keys(message.android).sort()).toEqual(['collapseKey', 'priority', 'ttl']);
    expect(message.data.version).toBe('1');
    expect(message.data.type).toBe('encrypted-activity');
    expect(message.data.eventId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(message.data.createdAt).toBe(String(now));
    expect(message.data.expiresAt).toBe(String(now + 60_000));
  });

  test('no field names a sender, room, name or text, and every wake id is fresh', () => {
    const a = wakePayload(1); const b = wakePayload(1);
    for (const data of [a, b]) {
      expect(Object.keys(data).sort()).toEqual(WAKE_KEYS);
      expect(Object.keys(data).join(',')).not.toMatch(/name|text|sender|room|body|title|from|conversation/i);
    }
    expect(a.eventId).not.toBe(b.eventId);
  });
});

describe('every wake path stays content-free (K3-1204)', () => {
  const row: PushRow = { _id: 'synthetic-hash', token: 'synthetic-token', accountIdentityReference: 'synthetic-account', deviceId: 'synthetic-device',
    deviceIdentityReference: 'synthetic-identity', trustEpoch: 1, updatedAt: new Date(0), registrationVersion: 'synthetic-version' };
  const active = { accountIdentityReference: row.accountIdentityReference, deviceId: row.deviceId, deviceIdentityReference: row.deviceIdentityReference,
    verificationKeyReference: 'synthetic-key', trustEpoch: 1, state: 'active' as const, createdAt: 0, lastTrustUpdate: 0 };

  test('the durable mailbox wave (what notifyEncryptedMailboxStored queues) reaches the provider with exactly the five keys', async () => {
    const now = Date.now();
    // The payload the durable runtime hands the dispatcher for a stored-mailbox wave; it reads nothing from the database.
    const slot = { _id: 1, generation: Long.fromNumber(1), state: 'leased',
      event: { id: '7c9e6679-7425-40de-944b-e07fc1f90ae7', createdAt: new Date(now), expiresAt: new Date(now + 60_000), routeKeys: ['synthetic-route-key'] } } as unknown as Slot;
    const data = new DurableWakeStore({ collection: () => ({}) } as unknown as Db).payload(slot);
    const provided: WakePayload[] = [];
    const dispatcher = new WakeDispatcher({ isCurrent: async () => true, removeObserved: async () => false, readActive: async () => active },
      async (_token, payload) => { provided.push(payload); }, () => true, wakePayload);
    expect(await dispatcher.dispatch(row, { data, authorized: async () => true, beforeSend: async () => true })).toBe('accepted');
    expect(provided).toHaveLength(1);
    expect(Object.keys(provided[0]).sort()).toEqual(WAKE_KEYS);
    expect(JSON.stringify(provided[0])).not.toMatch(/synthetic|route|room|sender|identity|name|text/i);
    // And through the real Firebase hand-off.
    await sendFcm(row.token, provided[0], 60_000, 'encrypted_activity');
    expect(Object.keys((sent[0] as { data: object }).data).sort()).toEqual(WAKE_KEYS);
  });

  test('call and call-cancel wakes carry exactly the five keys as well', async () => {
    for (const type of ['call', 'call-cancel'] as const) {
      sent.splice(0);
      const payload = callWakePayload(type, '7c9e6679-7425-40de-944b-e07fc1f90ae7', 1_800_000_000_000);
      expect(Object.keys(payload).sort()).toEqual(WAKE_KEYS);
      await sendFcm('synthetic-registration-token', payload, 45_000);
      const message = sent[0] as { data: Record<string, string>; notification?: unknown };
      expect(Object.keys(message.data).sort()).toEqual(WAKE_KEYS);
      expect(message.data.type).toBe(type);
      expect(message.notification).toBeUndefined();
    }
  });
});
