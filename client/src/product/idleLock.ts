/**
 * Idle auto-lock for shared family computers. Pure timing plus a small DOM-free watcher.
 * Time is wall-clock: a hidden or throttled tab keeps counting, and a computer that slept locks on wake.
 * During a call or a file transfer nothing idle-locks; the count starts fresh when it ends.
 */

export type IdleLockMinutes = 0 | 5 | 15 | 60;
/** 0 means Off. */
export const IDLE_LOCK_CHOICES: readonly IdleLockMinutes[] = [0, 5, 15, 60];
export const DEFAULT_IDLE_LOCK_MINUTES: IdleLockMinutes = 15;

export const normalizeIdleLockMinutes = (value: unknown): IdleLockMinutes =>
  IDLE_LOCK_CHOICES.includes(value as IdleLockMinutes) ? value as IdleLockMinutes : DEFAULT_IDLE_LOCK_MINUTES;

export type IdleLockDecision = { action: 'off' } | { action: 'paused' } | { action: 'lock' } | { action: 'wait'; inMs: number };

export const idleLockDecision = (state: { now: number; lastActivityAt: number; minutes: number; callInProgress: boolean }): IdleLockDecision => {
  if (state.minutes <= 0) return { action: 'off' };
  if (state.callInProgress) return { action: 'paused' };
  const limit = state.minutes * 60_000;
  // A clock that went backwards must not lock at once; count from now instead.
  if (state.now < state.lastActivityAt) return { action: 'wait', inMs: limit };
  const idle = state.now - state.lastActivityAt;
  return idle >= limit ? { action: 'lock' } : { action: 'wait', inMs: limit - idle };
};

/** Input that counts as someone being at the computer. */
export const IDLE_ACTIVITY_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'] as const;
/**
 * Showing or hiding the tab is not input: a screen lock, display sleep or another window fires it too.
 * It only triggers a check, so a tab shown after the idle time locks at once; real input then restarts the count.
 */
export const IDLE_CHECK_EVENTS = ['visibilitychange'] as const;

type LifecycleState = 'idle' | 'initiating' | 'ringing' | 'incoming' | 'connecting' | 'connected' | 'ending' | 'ended' | string;
const liveCallStates = new Set<LifecycleState>(['initiating', 'ringing', 'incoming', 'connecting', 'connected']);
/** A call pauses the idle lock only while it really rings or runs, so a call flag left behind never pauses it forever. */
export const callKeepsAppInUse = (callActive: boolean, lifecycle: LifecycleState): boolean => callActive && liveCallStates.has(lifecycle);

let holds = 0;
/** Work that must not be cut by an idle lock (a file transfer) holds it. Returns a release that counts once. */
export const holdIdleLock = (): (() => void) => {
  holds += 1;
  let released = false;
  return () => { if (released) return; released = true; holds -= 1; };
};
export const idleLockHeld = (): boolean => holds > 0;
/** File phases that move data right now. Waiting for the recipient is not one: that can take days. */
export const transferKeepsAppInUse = (phase: string | undefined): boolean => phase !== undefined && ['Preparing', 'Encrypting', 'Uploading', 'Downloading', 'Verifying'].includes(phase);

type ActivityTarget = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;

export interface IdleLockWatcherOptions {
  /** Receives the activity events (window, plus document for visibilitychange). */
  target: ActivityTarget | readonly ActivityTarget[];
  minutes: number;
  onLock: () => void;
  /** True while a live call or held work (see holdIdleLock) keeps the app in use; the count restarts when it ends. */
  callInProgress: () => boolean;
  now?: () => number;
  /** How often the clock is compared; the real deadline is wall-clock, so throttling only delays by up to this. */
  checkEveryMs?: number;
}

export const createIdleLockWatcher = (options: IdleLockWatcherOptions): { stop(): void } => {
  const now = options.now ?? Date.now;
  const targets: readonly ActivityTarget[] = Array.isArray(options.target) ? options.target : [options.target as ActivityTarget];
  if (options.minutes <= 0) return { stop: () => undefined };
  let lastActivityAt = now();
  let wasInCall = false;
  let done = false;
  const check = (): boolean => {
    if (done) return true;
    const inCall = options.callInProgress() || idleLockHeld();
    // A call or held work ending counts as activity: the count restarts from then.
    if (wasInCall && !inCall) lastActivityAt = now();
    wasInCall = inCall;
    if (idleLockDecision({ now: now(), lastActivityAt, minutes: options.minutes, callInProgress: inCall }).action !== 'lock') return false;
    stop();
    options.onLock();
    return true;
  };
  const onActivity = (): void => {
    // First input after a long sleep or a frozen tab: the idle time already passed, so lock rather than restart.
    if (check()) return;
    lastActivityAt = now();
  };
  const onCheck = (): void => { check(); };
  const listen = { capture: true, passive: true } as AddEventListenerOptions;
  for (const target of targets) {
    for (const type of IDLE_ACTIVITY_EVENTS) target.addEventListener(type, onActivity, listen);
    for (const type of IDLE_CHECK_EVENTS) target.addEventListener(type, onCheck, listen);
  }
  const timer = setInterval(check, options.checkEveryMs ?? 15_000);
  function stop(): void {
    if (done) return;
    done = true;
    clearInterval(timer);
    for (const target of targets) {
      for (const type of IDLE_ACTIVITY_EVENTS) target.removeEventListener(type, onActivity, listen);
      for (const type of IDLE_CHECK_EVENTS) target.removeEventListener(type, onCheck, listen);
    }
  }
  return { stop };
};
