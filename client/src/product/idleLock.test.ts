import { IDLE_LOCK_CHOICES, createIdleLockWatcher, idleLockDecision, normalizeIdleLockMinutes } from './idleLock';

const minute = 60_000;

describe('idle lock timing [unit test]', () => {
  it('offers Off, 5, 15 and 60 minutes and falls back to 15', () => {
    expect(IDLE_LOCK_CHOICES).toEqual([0, 5, 15, 60]);
    expect(normalizeIdleLockMinutes(60)).toBe(60);
    expect(normalizeIdleLockMinutes(0)).toBe(0);
    for (const value of [7, -1, '15', null, undefined, Number.NaN]) expect(normalizeIdleLockMinutes(value)).toBe(15);
  });
  it('waits until the full idle time has passed since the last input', () => {
    expect(idleLockDecision({ now: 15 * minute - 1, lastActivityAt: 0, minutes: 15, callInProgress: false })).toEqual({ action: 'wait', inMs: 1 });
    expect(idleLockDecision({ now: 15 * minute, lastActivityAt: 0, minutes: 15, callInProgress: false })).toEqual({ action: 'lock' });
    expect(idleLockDecision({ now: 20 * minute, lastActivityAt: 10 * minute, minutes: 5, callInProgress: false })).toEqual({ action: 'lock' });
  });
  it('never locks when turned off', () => expect(idleLockDecision({ now: 1e12, lastActivityAt: 0, minutes: 0, callInProgress: false })).toEqual({ action: 'off' }));
  it('never idle-locks during a call', () => expect(idleLockDecision({ now: 120 * minute, lastActivityAt: 0, minutes: 15, callInProgress: true })).toEqual({ action: 'paused' }));
  it('treats a clock that went backwards as fresh activity rather than locking at once', () => expect(idleLockDecision({ now: 0, lastActivityAt: 10 * minute, minutes: 5, callInProgress: false })).toEqual({ action: 'wait', inMs: 5 * minute }));
});

describe('idle lock watcher [unit test]', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());
  const setup = (minutes = 5, call = false) => {
    let now = 0; const target = new EventTarget(); const onLock = jest.fn(); let callInProgress = call;
    const watcher = createIdleLockWatcher({ target, minutes, now: () => now, callInProgress: () => callInProgress, onLock, checkEveryMs: 1_000 });
    const advance = (ms: number) => { now += ms; jest.advanceTimersByTime(ms); };
    return { target, onLock, watcher, advance, setCall: (value: boolean) => { callInProgress = value; } };
  };
  it('locks once after the idle time with no input', () => {
    const { onLock, advance, watcher } = setup();
    advance(5 * minute - 1_000); expect(onLock).not.toHaveBeenCalled();
    advance(1_000); expect(onLock).toHaveBeenCalledTimes(1);
    advance(10 * minute); expect(onLock).toHaveBeenCalledTimes(1);
    watcher.stop();
  });
  it.each(['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'visibilitychange'])('restarts the count on %s', (type) => {
    const { onLock, advance, target, watcher } = setup();
    advance(4 * minute); target.dispatchEvent(new Event(type));
    advance(4 * minute); expect(onLock).not.toHaveBeenCalled();
    advance(1 * minute); expect(onLock).toHaveBeenCalledTimes(1);
    watcher.stop();
  });
  it('keeps counting while the tab is hidden: wall-clock time decides, even if timers were held back', () => {
    let now = 0; const target = new EventTarget(); const onLock = jest.fn();
    const watcher = createIdleLockWatcher({ target, minutes: 15, now: () => now, callInProgress: () => false, onLock, checkEveryMs: 1_000 });
    target.dispatchEvent(new Event('visibilitychange')); // the tab goes into the background
    now += 20 * minute; // no timer ran meanwhile
    jest.advanceTimersByTime(1_000);
    expect(onLock).toHaveBeenCalledTimes(1);
    watcher.stop();
  });
  it('locks instead of restarting when the first input arrives after the idle time already passed (computer slept)', () => {
    let now = 0; const target = new EventTarget(); const onLock = jest.fn();
    const watcher = createIdleLockWatcher({ target, minutes: 5, now: () => now, callInProgress: () => false, onLock, checkEveryMs: 1_000 });
    now += 30 * minute; // asleep: no timer ran
    target.dispatchEvent(new Event('visibilitychange'));
    expect(onLock).toHaveBeenCalledTimes(1);
    watcher.stop();
  });
  it('does not lock during a call and starts a fresh count when the call ends', () => {
    const { onLock, advance, setCall, watcher } = setup(5, true);
    advance(30 * minute); expect(onLock).not.toHaveBeenCalled();
    setCall(false);
    advance(1_000); expect(onLock).not.toHaveBeenCalled();
    advance(5 * minute - 1_000); expect(onLock).not.toHaveBeenCalled();
    advance(1_000); expect(onLock).toHaveBeenCalledTimes(1);
    watcher.stop();
  });
  it('stops listening and checking when stopped', () => {
    const { onLock, advance, watcher } = setup();
    watcher.stop(); advance(60 * minute);
    expect(onLock).not.toHaveBeenCalled();
  });
  it('does nothing when turned off', () => {
    const { onLock, advance, watcher } = setup(0);
    advance(600 * minute); expect(onLock).not.toHaveBeenCalled();
    watcher.stop();
  });
});
