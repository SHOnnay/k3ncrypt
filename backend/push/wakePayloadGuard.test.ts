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

import { sendFcm, wakePayload } from './privateWake';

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
