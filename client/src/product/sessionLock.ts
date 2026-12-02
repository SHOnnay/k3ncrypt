/**
 * Lock now and idle lock share this one path. It reuses what already exists: the SDK's vault.lock(),
 * the locked account screen, and the boot path that lands on it. The reload is what clears decrypted
 * state: React state, SDK caches and open conversations go with the page, exactly as when the tab closes
 * (pagehide releases the conversation tab lease and sends the call end, as it already does).
 * Multi-tab: like unlocking, this applies to this tab only; each tab holds its own unlocked vault.
 */

export type AccountBootState = 'new' | 'locked';

/** The existing boot rule: a saved vault means the account starts locked. */
export const bootAccountState = (vaultMetadata: string | null | undefined): AccountBootState => vaultMetadata ? 'locked' : 'new';

export interface LockableSession {
  vault?: { lock(): void };
  /** Set when a call is in progress: Lock now ends it on purpose instead of letting the reload cut it. */
  endCall?: () => Promise<unknown>;
  /** Puts the UI in the locked account state right away, before the reload. */
  showLocked(): void;
  reload(): void;
}

export const lockVaultSession = async (session: LockableSession): Promise<void> => {
  if (session.endCall) await session.endCall().catch(() => undefined);
  session.vault?.lock();
  session.showLocked();
  session.reload();
};
