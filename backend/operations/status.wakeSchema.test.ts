// Readiness must fail (and log) when push is configured but the wake schema is missing: on 2026-12-01 a database move
// dropped it and every call and message wake was silently dropped.
const ready = { push: true, schema: false };
jest.mock('../db', () => ({ __esModule: true, default: {
  ping: jest.fn(async () => undefined), persistentStorageReady: () => true, requiredIndexesReady: jest.fn(async () => true), getDatabase: () => ({}),
} }));
jest.mock('../push/privateWake', () => ({ pushConfigured: () => ready.push }));
jest.mock('../push/durableWakeStore', () => ({ wakeSchemaReady: jest.fn(async () => ready.schema) }));
jest.mock('./metrics', () => ({ countEvent: jest.fn() }));

import { markRelayReady, readinessStatus } from './status';
import { countEvent } from './metrics';

describe('readiness and the push wake schema', () => {
  beforeAll(() => { markRelayReady('messaging'); markRelayReady('sync'); markRelayReady('private-network'); });
  beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  test('push configured and schema missing: not ready, loud log, counted', async () => {
    ready.push = true; ready.schema = false;
    await expect(readinessStatus()).rejects.toThrow('Push wake schema is missing.');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('WAKE_SCHEMA_NOT_READY'));
    expect(countEvent).toHaveBeenCalledWith('wake_schema_not_ready');
  });
  test('push configured and schema present: ready', async () => {
    ready.push = true; ready.schema = true;
    await expect(readinessStatus()).resolves.toMatchObject({ status: 'ready' });
  });
  test('push not configured: the wake schema does not gate readiness', async () => {
    ready.push = false; ready.schema = false;
    await expect(readinessStatus()).resolves.toMatchObject({ status: 'ready' });
  });
});
