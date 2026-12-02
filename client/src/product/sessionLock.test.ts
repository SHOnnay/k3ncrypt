import { BrowserSecureStorage } from '../../../service/src/storage/secureVault';
import { MemoryVaultPersistence } from '../../../service/src/storage/persistence';
import { LOCK_CHANNEL, bootAccountState, createLockGate, lockVaultSession, openLockChannel } from './sessionLock';

const passphrase = 'correct horse battery staple';
const bytes = (value: string): ArrayBuffer => new TextEncoder().encode(value).buffer as ArrayBuffer;

describe('Lock now / idle lock transition [integration test]', () => {
  it('locks the real vault, shows the locked account state, then reloads so no decrypted state stays in memory', async () => {
    const persistence = new MemoryVaultPersistence();
    const vault = new BrowserSecureStorage(persistence);
    await vault.initializeWithPassphrase(passphrase);
    await vault.write('product-session', 'conversations', bytes('private list'));
    const steps: string[] = [];

    await lockVaultSession({ vault, endCall: undefined, showLocked: () => steps.push(`locked:${vault.isLocked()}`), reload: () => steps.push('reload') });

    expect(vault.isLocked()).toBe(true);
    await expect(vault.read('product-session', 'conversations')).rejects.toThrow('locked');
    // The vault is already locked before the screen changes, and the reload comes last.
    expect(steps).toEqual(['locked:true', 'reload']);
    // After the reload the existing boot path finds the vault and lands on the same locked account state.
    expect(bootAccountState(await persistence.loadMetadata())).toBe('locked');
    // Nothing was deleted: the passphrase opens the same data again.
    const reopened = new BrowserSecureStorage(persistence);
    await reopened.unlock(passphrase);
    expect(new TextDecoder().decode(await reopened.read('product-session', 'conversations') as ArrayBuffer)).toBe('private list');
  }, 60_000);

  it('ends a call in progress first, on purpose, before locking', async () => {
    const steps: string[] = [];
    const vault = { lock: () => steps.push('vault.lock') };
    await lockVaultSession({ vault, endCall: async () => { steps.push('endCall'); }, showLocked: () => steps.push('showLocked'), reload: () => steps.push('reload') });
    expect(steps).toEqual(['endCall', 'vault.lock', 'showLocked', 'reload']);
  });

  it('tells the other tabs and closes this page\'s alerts before the reload', async () => {
    const steps: string[] = [];
    await lockVaultSession({ vault: { lock: () => steps.push('vault.lock') }, announce: () => steps.push('announce'), closeAlerts: () => steps.push('closeAlerts'), showLocked: () => steps.push('showLocked'), reload: () => steps.push('reload') });
    expect(steps).toEqual(['vault.lock', 'announce', 'closeAlerts', 'showLocked', 'reload']);
  });

  it('still locks when ending the call fails', async () => {
    const vault = { lock: jest.fn() }; const reload = jest.fn();
    await lockVaultSession({ vault, endCall: async () => { throw new Error('gone'); }, showLocked: () => undefined, reload });
    expect(vault.lock).toHaveBeenCalled(); expect(reload).toHaveBeenCalled();
  });

  it('starts new devices on account creation and existing vaults on unlock', () => {
    expect(bootAccountState(undefined)).toBe('new');
    expect(bootAccountState(null)).toBe('new');
    expect(bootAccountState('{"metadata":true}')).toBe('locked');
  });
});

describe('Lock now across tabs [integration test]', () => {
  it('a lock in one tab reaches every other tab through a content-free broadcast, never echoing back to the sender', async () => {
    const otherTab = jest.fn(); const thisTab = jest.fn();
    const sender = openLockChannel(thisTab); const receiver = openLockChannel(otherTab);
    try {
      sender.announce();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(otherTab).toHaveBeenCalledTimes(1);
      expect(thisTab).not.toHaveBeenCalled();
    } finally { sender.close(); receiver.close(); }
  });
  it('ignores anything on the channel that is not the lock word', async () => {
    const onLock = jest.fn(); const tab = openLockChannel(onLock);
    const stranger = new BroadcastChannel(LOCK_CHANNEL);
    try {
      stranger.postMessage({ lock: true, roomId: 'x' }); stranger.postMessage('unlock');
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(onLock).not.toHaveBeenCalled();
      stranger.postMessage('lock');
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(onLock).toHaveBeenCalledTimes(1);
    } finally { stranger.close(); tab.close(); }
  });
  it('works without BroadcastChannel (older browsers): this tab still locks', () => {
    const tab = openLockChannel(jest.fn(), null);
    expect(() => tab.announce()).not.toThrow(); tab.close();
  });
});

describe('a lock from another tab while this tab is unlocking [unit test]', () => {
  it('ignores the message while this tab is still locked', () => expect(createLockGate().remoteLock()).toBe('already-locked'));
  it('locks right after the unlock finishes instead of staying open', () => {
    const gate = createLockGate();
    gate.beginUnlock();
    expect(gate.remoteLock()).toBe('after-unlock');
    expect(gate.finishUnlock()).toBe(true);
    expect(gate.remoteLock()).toBe('already-locked');
  });
  it('locks at once once unlocked', () => {
    const gate = createLockGate();
    gate.beginUnlock(); expect(gate.finishUnlock()).toBe(false);
    expect(gate.remoteLock()).toBe('lock-now');
  });
  it('forgets a lock that arrived during an unlock that failed (wrong passphrase); the next unlock stays open', () => {
    const gate = createLockGate();
    gate.beginUnlock(); gate.remoteLock(); gate.cancelUnlock();
    expect(gate.remoteLock()).toBe('already-locked');
    gate.beginUnlock(); expect(gate.finishUnlock()).toBe(false);
  });
});
