import { generateKeyPairSync } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { inspect } from 'util';
import type { Db } from 'mongodb';
import { FakeGoogle, account, configurePush, fcmError, privatePem, sentReply, tokenReply, ACCESS, type Reply } from './fakeGoogle.fixture';
import { FcmClient, PushProviderError, readServiceAccount } from './fcmClient';
import { startPrivateWakeWorker, type WakePayload } from './privateWake';

const google = new FakeGoogle();
const DEVICE = 'synthetic-registration-token';
const data: WakePayload = { version: '1', type: 'encrypted-activity', eventId: '7c9e6679-7425-40de-944b-e07fc1f90ae7', createdAt: '1', expiresAt: '2' };
let restore: () => void;
beforeAll(() => google.start());
afterAll(() => google.stop());
beforeEach(() => { google.reset(); restore = configurePush(); });
afterEach(() => { jest.restoreAllMocks(); restore(); });

const load = (contents: unknown = account()) => { restore(); restore = configurePush(contents); return readServiceAccount(process.env.K3NCRYPT_FCM_SERVICE_ACCOUNT_PATH!); };
const client = (limits?: { sendTimeoutMs: number; tokenTimeoutMs: number }) => new FcmClient(load(), 'synthetic-project', limits);
const failure = (work: Promise<void>): Promise<PushProviderError> => work.then(() => { throw new Error('expected a failure'); }, (error) => error);
const pem = (type: 'rsa' | 'ec') => (type === 'rsa' ? generateKeyPairSync('rsa', { modulusLength: 1024 }) : generateKeyPairSync('ec', { namedCurve: 'P-256' })).privateKey.export({ format: 'pem', type: 'pkcs8' });

describe('credentials file', () => {
  test('a normal file is accepted, also without token_uri', () => {
    expect(load().clientEmail).toBe(account().client_email); expect(load(account({ token_uri: undefined })).clientEmail).toBe(account().client_email);
  });
  test.each([
    ['{"private_key": "synthetic-leak', 'not-json'], [[], 'not-service-account'], [account({ type: undefined }), 'not-service-account'], [account({ type: 'authorized_user' }), 'not-service-account'],
    [account({ project_id: 1 }), 'project'], [account({ client_email: 'nobody' }), 'address'], [account({ private_key: 'synthetic-leak' }), 'private-key'],
    [account({ private_key: pem('ec') }), 'private-key'], [account({ private_key: pem('rsa') }), 'private-key'],
    ...['https://oauth2.googleapis.com.elsewhere.example/token', 'http://oauth2.googleapis.com/token', 'https://oauth2.googleapis.com/token?x=1', 'https://127.0.0.1/token', '', null].map((token_uri): [unknown, string] => [account({ token_uri }), 'token-uri']),
  ])('case %#: refused with a fixed reason and none of the contents', (contents, problem) => {
    let thrown: unknown; try { load(contents); } catch (error) { thrown = error; }
    expect(thrown).toMatchObject({ code: 'app/invalid-credential', problem, message: 'app/invalid-credential' });
    expect(inspect(thrown, { depth: 9, showHidden: true })).not.toMatch(/synthetic-leak|elsewhere|PRIVATE KEY/);
  });
  test('a missing file is refused', () => { expect(() => readServiceAccount('/does/not/exist.json')).toThrow('app/invalid-credential'); });
  test.each(['', '../other', 'a/b', 'a?b', 'a b', '.a'])('project id %j cannot change the address', (id) => { expect(() => new FcmClient(load(), id)).toThrow('app/invalid-credential'); });
});

describe('sending', () => {
  test('asks only for the messaging scope', async () => {
    await client().send(DEVICE, data, 60_000);
    const claims = new URLSearchParams(google.tokenHits[0].body).get('assertion')!.split('.')[1];
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString()).scope).toBe('https://www.googleapis.com/auth/firebase.messaging');
  });
  test('every call has a time limit: a silent FCM host', async () => {
    google.onSend = () => 'hang';
    const began = Date.now(); const error = await failure(client({ sendTimeoutMs: 100, tokenTimeoutMs: 1_000 }).send(DEVICE, data, 900));
    expect(error.code).toBe('app/network-timeout'); expect(Date.now() - began).toBeLessThan(5_000);
  });
  test('every call has a time limit: a silent token host', async () => {
    google.onToken = () => 'hang';
    const error = await failure(client({ sendTimeoutMs: 1_000, tokenTimeoutMs: 100 }).send(DEVICE, data, 60_000));
    expect(error.code).toBe('app/invalid-credential'); expect(google.tokenHits).toHaveLength(3); expect(google.sendHits).toHaveLength(0);
  });
  test('no retry starts after the wake has expired', async () => {
    google.onSend = () => fcmError(503, 'UNAVAILABLE', 'UNAVAILABLE', { 'retry-after': '3' });
    const began = Date.now(); expect((await failure(client().send(DEVICE, data, 2_000))).code).toBe('messaging/server-unavailable');
    expect(google.sendHits).toHaveLength(1); expect(Date.now() - began).toBeLessThan(1_500);
  });
  test('a refused access token is dropped, so the next send uses a new one', async () => {
    google.onToken = (_hit, index) => tokenReply(`access-${index}`);
    google.onSend = (_hit, index) => index === 0 ? fcmError(401, 'UNAUTHENTICATED') : sentReply();
    const fcm = client(); await failure(fcm.send(DEVICE, data, 60_000)); await fcm.send(DEVICE, data, 60_000);
    expect(google.sendHits.map((hit) => hit.headers.authorization)).toEqual(['Bearer access-0', 'Bearer access-1']);
  });
  test('sends that arrive while a token is being renewed share that exchange', async () => {
    google.onToken = (_hit, index) => tokenReply(`access-${index}`, index === 0 ? 10 : 3600);
    const fcm = client(); await fcm.send(DEVICE, data, 60_000);
    await Promise.all(Array.from({ length: 8 }, () => fcm.send(DEVICE, data, 60_000))); expect(google.tokenHits).toHaveLength(2);
  });
  test.each<[string, Reply]>([
    ['no token', { status: 200, body: { expires_in: 3600 } }], ['no lifetime', { status: 200, body: { access_token: 'a' } }], ['a lifetime that is text', tokenReply('a', '3600')],
    ['a token that would split the header', tokenReply('a\r\nx: y')], ['no JSON', { status: 200, body: '<html>' }], ['a redirect', { status: 307, body: '', headers: { location: 'https://elsewhere.example/token' } }],
  ])('a token answer with %s is refused', async (_name, reply) => {
    google.onToken = () => reply;
    expect((await failure(client().send(DEVICE, data, 60_000))).code).toBe('app/invalid-credential'); expect(google.tokenHits).toHaveLength(1); expect(google.sendHits).toHaveLength(0);
  });
  test('an oversized answer is not kept, only its status counts', async () => {
    google.onSend = () => ({ status: 404, body: JSON.stringify({ error: { status: 'NOT_FOUND' }, padding: 'x'.repeat(200_000) }) });
    expect((await failure(client().send(DEVICE, data, 60_000))).code).toBe('messaging/unknown-error');
  });
  test('a code named like an object member is just unknown', async () => {
    google.onSend = () => fcmError(400, 'toString'); expect((await failure(client().send(DEVICE, data, 60_000))).code).toBe('messaging/unknown-error');
  });
  test.each([-1, NaN, Infinity])('a lifetime of %d is refused before any request', async (ttl) => {
    expect((await failure(client().send(DEVICE, data, ttl))).code).toBe('messaging/invalid-payload'); expect(google.tokenHits).toHaveLength(0);
  });
  test('errors hold a code and nothing else: no credential, token, registration or provider text, and nothing is printed', async () => {
    const printed = (['log', 'info', 'warn', 'error'] as const).map((name) => jest.spyOn(console, name).mockImplementation(() => undefined));
    for (const reply of [fcmError(400, 'INVALID_ARGUMENT'), fcmError(403, 'PERMISSION_DENIED'), { status: 400, body: `echo ${DEVICE}` }] as Reply[]) {
      google.onSend = () => reply; const error = await failure(client().send(DEVICE, data, 60_000));
      expect(error).toBeInstanceOf(PushProviderError);
      expect(inspect(error, { depth: 9, showHidden: true })).not.toMatch(new RegExp(`${DEVICE}|${ACCESS}|PRIVATE KEY|provider text|echo`));
    }
    google.onToken = () => ({ status: 400, body: { error: 'invalid_grant', error_description: 'provider text' } });
    expect(inspect(await failure(client().send(DEVICE, data, 60_000)), { depth: 9, showHidden: true })).not.toMatch(/provider text|invalid_grant|assertion/);
    for (const spy of printed) expect(spy).not.toHaveBeenCalled();
  });
});

describe('start', () => {
  // No schema and no rows: the worker finds nothing to do.
  const db = () => ({ collection: () => ({}) }) as unknown as Db;
  test('a good file is reported once, without contacting Google', () => {
    const info = jest.spyOn(console, 'info').mockImplementation(() => undefined);
    startPrivateWakeWorker(db())();
    expect(info.mock.calls.map(([line]) => JSON.parse(line).event)).toEqual(['push_credentials_ok']); expect(google.tokenHits).toHaveLength(0);
  });
  test('a bad file is reported with a fixed reason and the relay keeps running', () => {
    restore(); restore = configurePush(account({ token_uri: 'https://elsewhere.example/token' }));
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => startPrivateWakeWorker(db())()).not.toThrow();
    expect(JSON.parse(error.mock.calls[0][0])).toMatchObject({ event: 'push_credentials_invalid', reason: 'token-uri' });
    expect(error.mock.calls[0][0]).not.toMatch(/elsewhere|PRIVATE|synthetic/); expect(privatePem).toContain('PRIVATE');
  });
  test('push off: nothing is read or reported', () => {
    process.env.K3NCRYPT_FCM_ENABLED = 'false'; const spies = (['info', 'error'] as const).map((name) => jest.spyOn(console, name));
    startPrivateWakeWorker(db())(); for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

test('the relay has no Firebase SDK dependency', () => {
  const root = join(__dirname, '..', '..');
  expect(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).dependencies).not.toHaveProperty('firebase-admin');
  expect(readFileSync(join(root, 'package-lock.json'), 'utf8')).not.toMatch(/node_modules\/(firebase-admin|google-auth-library)"/);
});
