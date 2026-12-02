/**
 * Lock now and idle lock share this one path. It reuses what already exists: the SDK's vault.lock(),
 * the locked account screen, and the boot path that lands on it. The reload is what clears decrypted
 * state: React state, SDK caches and open conversations go with the page, exactly as when the tab closes
 * (pagehide releases the conversation tab lease and sends the call end, as it already does).
 * Multi-tab: Lock now tells every other tab through a content-free broadcast and they lock too (ending
 * a call there: the lock was explicit). The idle lock stays per tab: a tab someone is using is not idle.
 */

export type AccountBootState = 'new' | 'locked';

/** The existing boot rule: a saved vault means the account starts locked. */
export const bootAccountState = (vaultMetadata: string | null | undefined): AccountBootState => vaultMetadata ? 'locked' : 'new';

export interface LockableSession {
  vault?: { lock(): void };
  /** Set when a call is in progress: Lock now ends it on purpose instead of letting the reload cut it. */
  endCall?: () => Promise<unknown>;
  /** Tells the other tabs (Lock now only). */
  announce?: () => void;
  /** Closes this page's alerts so nothing stays on screen after the lock. */
  closeAlerts?: () => void;
  /** Puts the UI in the locked account state right away, before the reload. */
  showLocked(): void;
  reload(): void;
}

export const lockVaultSession = async (session: LockableSession): Promise<void> => {
  if (session.endCall) await session.endCall().catch(() => undefined);
  session.vault?.lock();
  session.announce?.();
  session.closeAlerts?.();
  session.showLocked();
  session.reload();
};

export const LOCK_CHANNEL = 'k3ncrypt-lock';
const LOCK_WORD = 'lock';

/** One fixed word on a same-origin channel; it carries nothing else. The sending tab never hears its own message. */
export const openLockChannel = (onRemoteLock: () => void, channelClass: typeof BroadcastChannel | null = typeof BroadcastChannel === 'undefined' ? null : BroadcastChannel): { announce(): void; close(): void } => {
  if (!channelClass) return { announce: () => undefined, close: () => undefined };
  const channel = new channelClass(LOCK_CHANNEL);
  channel.onmessage = (event: MessageEvent) => { if (event.data === LOCK_WORD) onRemoteLock(); };
  return { announce: () => { try { channel.postMessage(LOCK_WORD); } catch { /* channel closed */ } }, close: () => channel.close() };
};

/**
 * Lock messages while this tab unlocks: the key derivation takes seconds, so a lock from another tab
 * in that window is remembered and applied as soon as the unlock finishes.
 */
export const createLockGate = () => {
  let state: 'locked' | 'unlocking' | 'unlocked' = 'locked';
  let pending = false;
  return {
    beginUnlock(): void { state = 'unlocking'; pending = false; },
    cancelUnlock(): void { if (state === 'unlocking') state = 'locked'; pending = false; },
    /** True: a lock arrived meanwhile, so lock again instead of opening. */
    finishUnlock(): boolean {
      const lockAgain = pending;
      state = lockAgain ? 'locked' : 'unlocked';
      pending = false;
      return lockAgain;
    },
    remoteLock(): 'lock-now' | 'after-unlock' | 'already-locked' {
      if (state === 'unlocked') return 'lock-now';
      if (state === 'unlocking') { pending = true; return 'after-unlock'; }
      return 'already-locked';
    },
  };
};
