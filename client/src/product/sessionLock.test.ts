import { BrowserSecureStorage } from '../../../service/src/storage/secureVault';
import { MemoryVaultPersistence } from '../../../service/src/storage/persistence';
import { bootAccountState, lockVaultSession } from './sessionLock';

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
