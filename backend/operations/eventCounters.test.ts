import type { Db } from 'mongodb';
import { requestCallWake } from '../push/callWake';
import { recordAdmittedPushRoute } from '../push/privateWake';
import { DIAGNOSTIC_LINES, diagnose } from './eventCounters';
import { metricsSnapshot, testOnlyResetMetrics } from './metrics';

// K3-802: one log line per call or join is a timeline of people's activity. Counters replace it; the first few lines stay.
const ROOM = '3f1c2a9e-5b7d-4c11-8a42-0e6d9b7a1c55';
const saved = { ...process.env };
let log: jest.SpyInstance;
beforeEach(() => { testOnlyResetMetrics(); log = jest.spyOn(console, 'log').mockImplementation(() => undefined); });
afterEach(() => { process.env = { ...saved }; jest.restoreAllMocks(); testOnlyResetMetrics(); });
const events = async () => (await metricsSnapshot()).events as Record<string, number>;
const ring = (kind: 'ring' | 'cancel') => requestCallWake(undefined, { room: ROOM, recipient: 'recipient-id', callerAccount: 'account-id', callerDevice: 'device-id', wakeId: ROOM, kind });

it('counts every dropped ring but logs only the first few, without ids', async () => {
  for (let i = 0; i < 20; i++) ring('ring');
  expect((await events())['call_wake_dropped_ring_disabled']).toBe(20);
  expect(log).toHaveBeenCalledTimes(DIAGNOSTIC_LINES);
  expect(log).toHaveBeenCalledWith('call_wake_dropped', { kind: 'ring', reason: 'disabled' });
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/3f1c2a9e|-id/);
});

it('a different reason still gets its own first lines', async () => {
  for (let i = 0; i < 20; i++) ring('ring');
  log.mockClear();
  ring('cancel');
  expect(log).toHaveBeenCalledWith('call_wake_dropped', { kind: 'cancel', reason: 'disabled' });
});

it('counts skipped route captures the same way', async () => {
  delete process.env.K3NCRYPT_FCM_ENABLED;
  const input = { account: 'account-id', device: 'device-id', epoch: 1, room: ROOM, address: 'address-id', control: 'c', routingProof: 'p', current: () => true };
  for (let i = 0; i < 20; i++) recordAdmittedPushRoute(undefined, input);
  recordAdmittedPushRoute({} as Db, input);
  expect(await events()).toMatchObject({ 'push_route_capture_skipped_no-db': 20, 'push_route_capture_skipped_push-off': 1 });
  expect(log).toHaveBeenCalledTimes(DIAGNOSTIC_LINES + 1);
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/3f1c2a9e|-id/);
});

it('counts results, and every counter exists from the start so a zero is visible', async () => {
  expect(await events()).toMatchObject({ call_wake_result_ring_accepted: 0, call_wake_result_cancel_failed: 0, 'push_route_capture_skipped_no-device-auth_mux': 0, 'push_route_capture_skipped_no-device-auth_legacy': 0 });
  diagnose('call_wake_result', { kind: 'ring', result: 'accepted' });
  expect((await events())['call_wake_result_ring_accepted']).toBe(1);
  expect(log).toHaveBeenCalledWith('call_wake_result', { kind: 'ring', result: 'accepted' });
});
