/**
 * K3-901: what push does on the wire and what each provider answer leads to. Written against the firebase-admin version
 * first and kept unchanged for the direct client, so both are held to the same behaviour.
 */
import { verify } from 'crypto';
import { FakeGoogle, account, configurePush, fcmError, publicKey, sentReply, tokenReply, ACCESS, type Reply } from './fakeGoogle.fixture';
import type { WakeDispatcher as Dispatcher } from './wakeDispatcher';
import type { PushRow, WakePayload } from './privateWake';

const google = new FakeGoogle();
const DEVICE = 'synthetic-registration-token';
const data: WakePayload = { version: '1', type: 'encrypted-activity', eventId: '7c9e6679-7425-40de-944b-e07fc1f90ae7', createdAt: '1800000000000', expiresAt: '1800000060000' };
let restore: () => void;
let wake: typeof import('./privateWake');
let WakeDispatcher: typeof Dispatcher;

beforeAll(() => google.start());
afterAll(() => google.stop());
beforeEach(async () => {
  google.reset(); restore = configurePush();
  jest.resetModules(); // a new process: nothing cached from the test before
  wake = await import('./privateWake'); ({ WakeDispatcher } = await import('./wakeDispatcher'));
});
afterEach(() => restore());

const send = (ttl = 60_000, collapse: string | undefined = 'encrypted_activity') => wake.sendFcm(DEVICE, data, ttl, collapse);
const codeOf = (work: Promise<void>) => work.then(() => 'sent', (error: { code?: string }) => error.code ?? 'no-code');

describe('the request', () => {
  test('one POST to the v1 endpoint of the configured project, with exactly this message', async () => {
    await send();
    expect(google.sendHits).toHaveLength(1);
    const [hit] = google.sendHits;
    expect([hit.host, hit.method, hit.path]).toEqual(['fcm.googleapis.com', 'POST', '/v1/projects/synthetic-project/messages:send']);
    expect(hit.headers.authorization).toBe(`Bearer ${ACCESS}`);
    expect(hit.headers['content-type']).toMatch(/^application\/json/);
    expect(JSON.parse(hit.body)).toEqual({ message: { token: DEVICE, data, android: { priority: 'high', ttl: '60s', collapse_key: 'encrypted_activity' } } });
  });
  test('a call wake has no collapse key', async () => {
    await wake.sendFcm(DEVICE, { ...data, type: 'call' }, 45_000);
    expect(JSON.parse(google.sendHits[0].body)).toEqual({ message: { token: DEVICE, data: { ...data, type: 'call' }, android: { priority: 'high', ttl: '45s' } } });
  });
  test.each([[59_750, '59.750000000s'], [1_001, '1.001000000s'], [7, '0.007000000s'], [1_000, '1s']])('a TTL of %i ms is written as %s', async (ttl, text) => {
    await send(ttl); expect(JSON.parse(google.sendHits[0].body).message.android.ttl).toBe(text);
  });
  test('the project comes from the setting, not from the credentials file', async () => {
    process.env.K3NCRYPT_FCM_PROJECT_ID = 'other-project';
    await send(); expect(google.sendHits[0].path).toBe('/v1/projects/other-project/messages:send');
  });
});

describe('the access token', () => {
  test('is exchanged at the Google token host for an RS256 assertion valid for one hour', async () => {
    const before = Math.floor(Date.now() / 1000);
    await send();
    const [hit] = google.tokenHits;
    expect([hit.host, hit.method, hit.path]).toEqual(['oauth2.googleapis.com', 'POST', '/token']);
    expect(hit.headers['content-type']).toMatch(/^application\/x-www-form-urlencoded/);
    const form = new URLSearchParams(hit.body);
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const [header, claims, signature] = form.get('assertion')!.split('.');
    expect(JSON.parse(Buffer.from(header, 'base64url').toString()).alg).toBe('RS256');
    expect(verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
    const claim = JSON.parse(Buffer.from(claims, 'base64url').toString());
    expect(claim).toMatchObject({ iss: account().client_email, aud: 'https://oauth2.googleapis.com/token' });
    expect(claim.exp - claim.iat).toBe(3600); expect(claim.iat).toBeGreaterThanOrEqual(before);
    expect(claim.scope.split(' ')).toContain('https://www.googleapis.com/auth/firebase.messaging');
  });
  test('is reused for later sends, and concurrent first sends share one exchange', async () => {
    await Promise.all([send(), send(), send()]); await send();
    expect(google.tokenHits).toHaveLength(1); expect(google.sendHits).toHaveLength(4);
  });
  test('is replaced when less than five minutes of life are left', async () => {
    google.onToken = (_hit, index) => tokenReply(`access-${index}`, index === 0 ? 299 : 3600);
    await send(); await send(); await send();
    expect(google.sendHits.map((hit) => hit.headers.authorization)).toEqual(['Bearer access-0', 'Bearer access-1', 'Bearer access-1']);
  });
  test('refused credentials: no send, a permanent error, and the next send asks again', async () => {
    google.onToken = (_hit, index) => index === 0 ? { status: 400, body: { error: 'invalid_grant', error_description: 'synthetic' } } : tokenReply();
    expect(await codeOf(send())).toBe('app/invalid-credential');
    expect(google.tokenHits).toHaveLength(1); expect(google.sendHits).toHaveLength(0);
    expect(await codeOf(send())).toBe('sent');
  });
  test('a busy token host is retried and then the push goes out', async () => {
    google.onToken = (_hit, index) => index === 0 ? { status: 503, body: {} } : tokenReply();
    expect(await codeOf(send())).toBe('sent'); expect(google.tokenHits).toHaveLength(2);
  });
  test('a token host that stays down is retried three times', async () => {
    google.onToken = () => ({ status: 500, body: {} });
    expect(await codeOf(send())).toBe('app/invalid-credential'); expect(google.tokenHits).toHaveLength(4); expect(google.sendHits).toHaveLength(0);
  }, 15_000);
});

/** Provider answer, the code it becomes, and what the dispatcher makes of it. Only 'retired' removes the registration. */
const answers: [string, Reply, string, 'retired' | 'retry' | 'rate-limited' | 'failed'][] = [
  ['404 UNREGISTERED', fcmError(404, 'NOT_FOUND', 'UNREGISTERED'), 'messaging/registration-token-not-registered', 'retired'],
  ['404 NOT_FOUND without an FCM code', fcmError(404, 'NOT_FOUND'), 'messaging/registration-token-not-registered', 'retired'],
  ['400 INVALID_ARGUMENT', fcmError(400, 'INVALID_ARGUMENT', 'INVALID_ARGUMENT'), 'messaging/invalid-argument', 'failed'],
  ['403 SENDER_ID_MISMATCH', fcmError(403, 'PERMISSION_DENIED', 'SENDER_ID_MISMATCH'), 'messaging/mismatched-credential', 'failed'],
  ['403 PERMISSION_DENIED', fcmError(403, 'PERMISSION_DENIED'), 'messaging/mismatched-credential', 'failed'],
  ['401 UNAUTHENTICATED', fcmError(401, 'UNAUTHENTICATED'), 'messaging/third-party-auth-error', 'failed'],
  ['401 THIRD_PARTY_AUTH_ERROR', fcmError(401, 'UNAUTHENTICATED', 'THIRD_PARTY_AUTH_ERROR'), 'messaging/third-party-auth-error', 'failed'],
  ['429 QUOTA_EXCEEDED', fcmError(429, 'RESOURCE_EXHAUSTED', 'QUOTA_EXCEEDED'), 'messaging/message-rate-exceeded', 'rate-limited'],
  ['429 RESOURCE_EXHAUSTED', fcmError(429, 'RESOURCE_EXHAUSTED'), 'messaging/message-rate-exceeded', 'rate-limited'],
  ['500 INTERNAL', fcmError(500, 'INTERNAL', 'INTERNAL'), 'messaging/internal-error', 'retry'],
  ['an unknown code', fcmError(400, 'SOMETHING_NEW'), 'messaging/unknown-error', 'failed'],
  ['400 without JSON', { status: 400, body: '<html>' }, 'messaging/invalid-argument', 'failed'],
  ['401 without JSON', { status: 401, body: '<html>' }, 'messaging/authentication-error', 'failed'],
  ['403 without JSON', { status: 403, body: '<html>' }, 'messaging/authentication-error', 'failed'],
  ['404 without JSON', { status: 404, body: '<html>' }, 'messaging/unknown-error', 'failed'],
  ['429 without JSON', { status: 429, body: '<html>' }, 'messaging/unknown-error', 'failed'],
  ['500 without JSON', { status: 500, body: '<html>' }, 'messaging/internal-error', 'retry'],
  ['a redirect', { status: 302, body: '', headers: { location: 'https://elsewhere.example/' } }, 'messaging/unknown-error', 'failed'],
  ['200 without JSON', { status: 200, body: 'ok' }, 'messaging/unknown-error', 'failed'],
  ['200 with an error inside', { status: 200, body: { error: { status: 'UNAVAILABLE' } } }, 'messaging/server-unavailable', 'retry'],
];
describe('provider answers', () => {
  const row: PushRow = { _id: 'synthetic-hash', token: DEVICE, accountIdentityReference: 'a', deviceId: 'd', deviceIdentityReference: 'i', trustEpoch: 1, updatedAt: new Date(0), registrationVersion: 'v' };
  const dispatch = async (lifetime = 60_000) => {
    const removeObserved = jest.fn(async () => true);
    const store = { isCurrent: async () => true, removeObserved, readActive: async () => ({ accountIdentityReference: 'a', deviceId: 'd', deviceIdentityReference: 'i', verificationKeyReference: 'k', trustEpoch: 1, state: 'active' as const, createdAt: 0, lastTrustUpdate: 0 }) };
    const dispatcher = new WakeDispatcher(store, (token, payload, ttl) => wake.sendFcm(token, payload, ttl, 'encrypted_activity'), () => true, wake.wakePayload);
    const now = Date.now();
    const result = await dispatcher.dispatch(row, { data: { ...data, createdAt: String(now), expiresAt: String(now + lifetime) }, authorized: async () => true, beforeSend: async () => true });
    return { result, removed: removeObserved.mock.calls.length, retired: dispatcher.snapshot().retired };
  };
  test.each(answers)('%s', async (_name, reply, code, outcome) => {
    google.onSend = () => reply;
    expect(await codeOf(send())).toBe(code);
    expect(google.sendHits).toHaveLength(1); // none of these is retried inside one send
    const seen = await dispatch();
    expect(seen).toEqual(outcome === 'retired' ? { result: 'rejected', removed: 1, retired: 1 } : { result: outcome, removed: 0, retired: 0 });
  });
  test('503 is retried at once and then after a second, with the same message', async () => {
    google.onSend = (_hit, index) => index < 2 ? fcmError(503, 'UNAVAILABLE', 'UNAVAILABLE') : sentReply();
    const began = Date.now(); expect(await codeOf(send())).toBe('sent');
    expect(Date.now() - began).toBeGreaterThanOrEqual(950);
    expect(new Set(google.sendHits.map((hit) => hit.body)).size).toBe(1); expect(google.sendHits).toHaveLength(3);
  });
  test('503 with Retry-After waits that long', async () => {
    google.onSend = (_hit, index) => index === 0 ? fcmError(503, 'UNAVAILABLE', 'UNAVAILABLE', { 'retry-after': '2' }) : sentReply();
    const began = Date.now(); expect(await codeOf(send())).toBe('sent'); expect(Date.now() - began).toBeGreaterThanOrEqual(1_950);
  });
  test('503 with a Retry-After over a minute is not retried', async () => {
    google.onSend = () => fcmError(503, 'UNAVAILABLE', 'UNAVAILABLE', { 'retry-after': '61' });
    expect(await codeOf(send())).toBe('messaging/server-unavailable'); expect(google.sendHits).toHaveLength(1);
    expect(await dispatch()).toEqual({ result: 'retry', removed: 0, retired: 0 });
  });
  test('503 every time ends after five attempts', async () => {
    google.onSend = () => fcmError(503, 'UNAVAILABLE', 'UNAVAILABLE');
    expect(await codeOf(send())).toBe('messaging/server-unavailable'); expect(google.sendHits).toHaveLength(5);
  }, 20_000);
  test('a dropped connection is retried', async () => {
    google.onSend = (_hit, index) => index === 0 ? 'reset' : sentReply();
    expect(await codeOf(send())).toBe('sent'); expect(google.sendHits).toHaveLength(2);
  });
  test('connections that keep dropping are a network error, retried later', async () => {
    google.onSend = () => 'reset';
    expect(await codeOf(send())).toBe('app/network-error'); expect(google.sendHits).toHaveLength(5);
  }, 20_000);
  test('no answer: the dispatcher gives up when the wake expires and keeps the registration', async () => {
    google.onSend = () => 'hang';
    expect(await dispatch(700)).toEqual({ result: 'timeout', removed: 0, retired: 0 });
  });
});

describe('the credentials file', () => {
  const failsWith = async (contents: unknown): Promise<string> => {
    restore(); restore = configurePush(contents);
    const outcome = await wake.sendFcm(DEVICE, data, 60_000).then(() => 'sent', () => 'refused');
    expect(google.tokenHits).toHaveLength(0); expect(google.sendHits).toHaveLength(0);
    return outcome;
  };
  test.each([
    ['not JSON', '{'], ['not an object', '"text"'], ['no project', account({ project_id: undefined })], ['no key', account({ private_key: undefined })],
    ['no address', account({ client_email: '' })], ['a key that does not parse', account({ private_key: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n' })],
  ])('%s: refused before any request', async (_name, contents) => { expect(await failsWith(contents)).toBe('refused'); });
  test('push switched off: nothing is read or sent', async () => {
    process.env.K3NCRYPT_FCM_ENABLED = 'false';
    await expect(send()).rejects.toThrow('PUSH_DISABLED'); expect(google.tokenHits).toHaveLength(0); expect(google.sendHits).toHaveLength(0);
  });
});
