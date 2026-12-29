import type { Db } from 'mongodb';
import { roomCleanupEnabled, startRoomCleanup } from './roomCleanup';

describe('K3-802 room cleanup switch', () => {
  const untouched = new Proxy({}, { get: () => { throw new Error('the database was used'); } }) as Db;
  beforeEach(() => jest.useFakeTimers()); afterEach(() => { jest.useRealTimers(); delete process.env.K3NCRYPT_MAINTENANCE_MODE; });

  it.each([undefined, '', 'true', 'ON', '1'])('is off for %p, so nothing existing changes before the operator says so', (value) => {
    startRoomCleanup(untouched, { K3NCRYPT_ROOM_CLEANUP: value });
    expect(jest.getTimerCount()).toBe(0);
  });
  it('starts only for "on", stops when asked, and rests during maintenance', () => {
    const stop = startRoomCleanup(untouched, { K3NCRYPT_ROOM_CLEANUP: 'on' });
    expect(jest.getTimerCount()).toBe(1); stop(); expect(jest.getTimerCount()).toBe(0);
    expect(roomCleanupEnabled({ K3NCRYPT_ROOM_CLEANUP: 'on' })).toBe(true);
    process.env.K3NCRYPT_MAINTENANCE_MODE = 'true';
    expect(roomCleanupEnabled({ K3NCRYPT_ROOM_CLEANUP: 'on' })).toBe(false);
  });
});
