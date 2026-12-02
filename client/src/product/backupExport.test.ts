import { readFileSync, readdirSync, statSync } from 'fs';
import { join, resolve } from 'path';
import { BrowserSecureStorage } from '../../../service/src/storage/secureVault';
import { MemoryVaultPersistence } from '../../../service/src/storage/persistence';
import { openBackupArchive, parseRecoveryWords } from '../../../service/src/backup/backupV1Open';
import {
  BACKUP_KEY_TYPE, RecoveryKeyNotSavedError, WEB_HISTORY_TYPES, WEB_IDENTITY_KIT_TYPES, WEB_PICKLE_KEY_NAMESPACE, backupKindOf, buildBackup, checkVaultPassphrase,
  commitRecoveryKey, confirmSavedBackup, confirmationMatches, createWebBackup, hasRecoveryKey, lastBackupAt, newRecoveryKey, pickConfirmationPositions, type BackupVault,
} from './backupExport';

const bytes = (text: string): ArrayBuffer => new TextEncoder().encode(text).buffer as ArrayBuffer;
const text = (value: Uint8Array): string => new TextDecoder().decode(value);
const NOW = new Date(2026, 11, 2, 9, 5).getTime();
const PASSPHRASE = 'correct horse battery staple';

const seededVault = async (persistence = new MemoryVaultPersistence()): Promise<BrowserSecureStorage> => {
  const vault = new BrowserSecureStorage(persistence);
  await vault.initializeWithPassphrase(PASSPHRASE);
  await vault.write('vodozemac-account', 'local', bytes('encrypted-account-pickle'));
  await vault.write('product-session', 'conversations', bytes('[{"roomId":"r1"}]'));
  await vault.write('contact-identity', 'remote-address-1', bytes('{"identityId":"K3 TEST","verification":"verified"}'));
  await vault.write('product-messages', 'room-1', bytes('[{"text":"hello"}]'));
  await vault.write('product-unread', 'all', bytes('{}'));
  // Never exported:
  await vault.write('vodozemac-session', 'contact:session', bytes('session-pickle'));
  await vault.write('vodozemac-session-index', 'contact', bytes('index'));
  await vault.write('modern-outbox', 'room-1', bytes('outbox'));
  await vault.write('device-lifecycle', 'local', bytes('lifecycle'));
  await vault.write('application-settings', 'local', bytes('settings'));
  return vault;
};

const confirmTyped = (words: readonly string[], askAt: readonly number[]): string[] => askAt.map((position) => ` ${words[position].toUpperCase()} `);
const withKey = async (vault: BackupVault): Promise<string> => {
  const pending = await newRecoveryKey();
  const words = pending.words.join(' ');
  await commitRecoveryKey(vault, pending, confirmTyped(pending.words, pending.askAt));
  return words;
};

describe('web backup recovery key', () => {
  it('keeps a new key only after 3 words are typed back, and never stores the words', async () => {
    const vault = await seededVault();
    expect(await hasRecoveryKey(vault)).toBe(false);
    const pending = await newRecoveryKey();
    expect(pending.askAt).toHaveLength(3);
    await expect(commitRecoveryKey(vault, pending, ['nope', 'nope', 'nope'])).rejects.toThrow('do not match');
    expect(await hasRecoveryKey(vault)).toBe(false);
    const typed = confirmTyped(pending.words, pending.askAt);
    expect(confirmationMatches(pending, typed)).toBe(true);
    await commitRecoveryKey(vault, pending, typed);
    expect(pending.archiveKey.every((byte) => byte === 0)).toBe(true);
    expect(await hasRecoveryKey(vault)).toBe(true);
    // Only the archive key and a cleared "Last backup"; the words are stored nowhere.
    expect((await vault.listRecordIds(BACKUP_KEY_TYPE, 10)).recordIds).toEqual(['archive-key', 'last-export']);
    expect(await lastBackupAt(vault)).toBeUndefined();
  });

  it('B1: a failed save wipes the key, a retry is refused, and an all-zero key is never stored or used', async () => {
    const vault = await seededVault();
    let failures = 1;
    const flaky: BackupVault = Object.assign(Object.create(vault) as BrowserSecureStorage, {
      compareAndSwapRecords: async (updates: Parameters<BackupVault['compareAndSwapRecords']>[0]) => { if (failures-- > 0) throw new Error('quota'); return vault.compareAndSwapRecords(updates); },
    });
    const pending = await newRecoveryKey();
    const typed = confirmTyped(pending.words, pending.askAt);
    await expect(commitRecoveryKey(flaky, pending, typed)).rejects.toBeInstanceOf(RecoveryKeyNotSavedError);
    expect(pending.archiveKey.every((byte) => byte === 0)).toBe(true);
    // Retrying with the same (now wiped) key is refused even though the vault would accept the write now.
    await expect(commitRecoveryKey(flaky, pending, typed)).rejects.toBeInstanceOf(RecoveryKeyNotSavedError);
    expect(await hasRecoveryKey(vault)).toBe(false);
    // An all-zero key that somehow got stored is never used to seal.
    await vault.write(BACKUP_KEY_TYPE, 'archive-key', new ArrayBuffer(32));
    await expect(buildBackup(vault, NOW)).rejects.toThrow('damaged');
  });

  it('S3: a new recovery key clears "Last backup"', async () => {
    const vault = await seededVault();
    await withKey(vault);
    const prepared = await buildBackup(vault, NOW);
    expect(await confirmSavedBackup(vault, prepared, prepared.files.map((file) => file.bytes.slice()))).toBe(true);
    expect(await lastBackupAt(vault)).toBe(NOW);
    await withKey(vault);
    expect(await lastBackupAt(vault)).toBeUndefined();
  });

  it('a failed key write leaves the old key and its "Last backup" as they were', async () => {
    const vault = await seededVault();
    await withKey(vault);
    const prepared = await buildBackup(vault, NOW);
    await confirmSavedBackup(vault, prepared, prepared.files.map((file) => file.bytes));
    const keyBefore = new Uint8Array((await vault.read(BACKUP_KEY_TYPE, 'archive-key'))!);
    const refusing: BackupVault = Object.assign(Object.create(vault) as BrowserSecureStorage, { compareAndSwapRecords: async () => false });
    const pending = await newRecoveryKey();
    await expect(commitRecoveryKey(refusing, pending, confirmTyped(pending.words, pending.askAt))).rejects.toBeInstanceOf(RecoveryKeyNotSavedError);
    expect(new Uint8Array((await vault.read(BACKUP_KEY_TYPE, 'archive-key'))!)).toEqual(keyBefore);
    expect(await lastBackupAt(vault)).toBe(NOW);
  });

  it('the UI surface hands out key handles without the archive key, commits each once, and refuses foreign objects', async () => {
    const vault = await seededVault();
    const surface = createWebBackup(vault);
    const handle = await surface.newKey();
    expect(Object.keys(handle).sort()).toEqual(['askAt', 'wipe', 'words']);
    expect(Object.isFrozen(handle)).toBe(true);
    const typed = confirmTyped(handle.words, handle.askAt);
    // A look-alike object (same words) is refused.
    await expect(surface.commit({ words: handle.words, askAt: handle.askAt, wipe: () => undefined }, typed)).rejects.toBeInstanceOf(RecoveryKeyNotSavedError);
    await expect(surface.commit(handle, ['no', 'no', 'no'])).rejects.toThrow('do not match');
    await surface.commit(handle, typed);
    expect(await surface.hasKey()).toBe(true);
    await expect(surface.commit(handle, typed)).rejects.toBeInstanceOf(RecoveryKeyNotSavedError);
    // A key wiped before commit (page closed) is refused.
    const closed = await surface.newKey(); closed.wipe();
    await expect(surface.commit(closed, confirmTyped(closed.words, closed.askAt))).rejects.toBeInstanceOf(RecoveryKeyNotSavedError);
    // Prepared backups: only ones this surface made count, and each once.
    const outside = await buildBackup(vault, NOW);
    expect(await surface.confirmSaved(outside, outside.files.map((file) => file.bytes))).toBe(false);
    expect(await surface.lastBackupAt()).toBeUndefined();
    const prepared = await surface.build();
    expect(await surface.confirmSaved({ at: prepared.at, files: prepared.files }, prepared.files.map((file) => file.bytes))).toBe(false);
    expect(await surface.confirmSaved(prepared, prepared.files.map((file) => file.bytes))).toBe(true);
    expect(await surface.lastBackupAt()).toBe(prepared.at);
    expect(await surface.confirmSaved(prepared, prepared.files.map((file) => file.bytes))).toBe(false);
  });

  it('re-authentication accepts only the vault passphrase and never writes', async () => {
    const persistence = new MemoryVaultPersistence();
    await seededVault(persistence);
    const metadata = await persistence.loadMetadata();
    expect(await checkVaultPassphrase(PASSPHRASE, async () => metadata)).toBe(true);
    expect(await checkVaultPassphrase('wrong passphrase here', async () => metadata)).toBe(false);
    expect(await checkVaultPassphrase(PASSPHRASE, async () => undefined)).toBe(false);
    expect(await persistence.loadMetadata()).toBe(metadata);
  });
});

describe('web backup export', () => {
  it('refuses to build without a recovery key', async () => {
    await expect(buildBackup(await seededVault(), NOW)).rejects.toThrow('Create a recovery key first.');
  });

  it('builds a dated web kit and history that open with the words, with only the listed records', async () => {
    const vault = await seededVault();
    const words = await withKey(vault);
    const prepared = await buildBackup(vault, NOW);
    expect(prepared.files.map((file) => file.name)).toEqual(['k3ncrypt-web-identity-kit-20261202-0905.k3b', 'k3ncrypt-web-history-20261202-0905.k3b']);
    expect(await lastBackupAt(vault)).toBeUndefined();

    const parsed = await parseRecoveryWords(words);
    if (parsed.kind !== 'ok') throw new Error('words did not parse');
    const kit = await openBackupArchive(prepared.files[0].bytes, parsed.archiveKey, 'identity-kit');
    const history = await openBackupArchive(prepared.files[1].bytes, parsed.archiveKey, 'history');
    expect(kit.createdAt).toBe(NOW);
    expect(kit.records.map((record) => `${record.ns}|${record.id}`).sort()).toEqual([
      'web:contact-identity|remote-address-1', 'web:pickle-key|local', 'web:product-session|conversations', 'web:vodozemac-account|local',
    ]);
    expect(text(kit.records.find((record) => record.ns === 'web:vodozemac-account')!.v)).toBe('encrypted-account-pickle');
    const pickle = kit.records.find((record) => record.ns === WEB_PICKLE_KEY_NAMESPACE)!.v;
    await vault.withVodozemacPickleKey(async (key) => { expect(Buffer.from(pickle).equals(Buffer.from(key))).toBe(true); });
    expect(history.records.map((record) => `${record.ns}|${record.id}`).sort()).toEqual(['web:product-messages|room-1', 'web:product-unread|all']);
    expect(text(history.records[0].v)).toContain('hello');
    await expect(openBackupArchive(prepared.files[0].bytes, parsed.archiveKey, 'history')).rejects.toThrow();
  });

  it('S1: records "Last backup" only when both saved files are picked back unchanged', async () => {
    const vault = await seededVault();
    await withKey(vault);
    const prepared = await buildBackup(vault, NOW);
    const [kit, history] = prepared.files.map((file) => file.bytes.slice());
    expect(await confirmSavedBackup(vault, prepared, [kit])).toBe(false);
    const changed = history.slice(); changed[changed.length - 1] ^= 1;
    expect(await confirmSavedBackup(vault, prepared, [kit, changed])).toBe(false);
    const older = await buildBackup(vault, NOW - 60_000);
    expect(await confirmSavedBackup(vault, prepared, older.files.map((file) => file.bytes))).toBe(false);
    expect(await lastBackupAt(vault)).toBeUndefined();
    expect(await confirmSavedBackup(vault, prepared, [history, kit])).toBe(true);
    expect(await lastBackupAt(vault)).toBe(NOW);
  });

  it('never exports sessions, outboxes, device state, settings or the backup key', () => {
    for (const recordType of ['vodozemac-session', 'vodozemac-session-index', 'vodozemac-commit', 'modern-outbox', 'modern-publication', 'modern-inbound-failure-v1',
      'conversation-session-audit', 'conversation-session-renewal', 'conversation-session-repair', 'conversation-join-introduction', 'device-lifecycle',
      'device-lifecycle-highwater', 'sync-runtime', 'recovery-runtime', 'group-security', 'application-settings', 'product-message-quarantine', BACKUP_KEY_TYPE]) {
      expect(backupKindOf(recordType)).toBeUndefined();
    }
    expect(WEB_IDENTITY_KIT_TYPES.filter((recordType) => WEB_HISTORY_TYPES.includes(recordType))).toEqual([]);
    expect(backupKindOf('contact-identity')).toBe('identity-kit');
    expect(backupKindOf('product-messages')).toBe('history');
  });

  it('fails closed when a record list is cut short, and wipes plain record bytes afterwards', async () => {
    const handed: Uint8Array[] = [];
    const key = new Uint8Array(32).fill(9);
    const fake = (truncatedType?: string): BackupVault => ({
      read: async (recordType, recordId) => {
        if (recordType === BACKUP_KEY_TYPE) return recordId === 'archive-key' ? key.slice().buffer as ArrayBuffer : undefined;
        const value = new TextEncoder().encode(`${recordType}/${recordId}`); handed.push(value); return value.buffer as ArrayBuffer;
      },
      write: async () => undefined,
      compareAndSwapRecords: async () => true,
      listRecordIds: async (recordType) => ({ recordIds: ['local'], truncated: recordType === truncatedType }),
      withVodozemacPickleKey: async (operation) => operation(new Uint8Array(32).fill(1)),
    });
    await expect(buildBackup(fake('product-messages'), NOW)).rejects.toThrow('Too many saved records');
    expect(handed.length).toBeGreaterThan(0);
    expect(handed.every((value) => value.every((byte) => byte === 0))).toBe(true);
    handed.length = 0;
    await buildBackup(fake(), NOW);
    expect(handed.every((value) => value.every((byte) => byte === 0))).toBe(true);
  });

  it('S4: the UI surface has only the backup actions, not vault reads or writes', async () => {
    const surface = createWebBackup(await seededVault());
    expect(Object.keys(surface).sort()).toEqual(['build', 'commit', 'confirmSaved', 'hasKey', 'lastBackupAt', 'newKey']);
  });

  it('asks for 3 different positions out of 24, evenly', () => {
    for (let round = 0; round < 50; round += 1) {
      const positions = pickConfirmationPositions();
      expect(positions).toHaveLength(3);
      expect(new Set(positions).size).toBe(3);
      expect(positions.every((position) => position >= 0 && position < 24)).toBe(true);
      expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    }
    let call = 0;
    // A draw in the biased top sliver is skipped.
    expect(pickConfirmationPositions((out) => { out[0] = [0xffff_ffff, 5, 5, 1, 30][call++]; return out; })).toEqual([1, 5, 6]);
  });
});

describe('backup code boundaries', () => {
  const root = resolve(__dirname, '../../..');
  const sourceFiles = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });

  it('no product code imports the test-only archive opener', () => {
    const offenders = [...sourceFiles(join(root, 'client/src')), ...sourceFiles(join(root, 'service/src'))]
      .filter((path) => !path.endsWith('backupV1Open.ts') && readFileSync(path, 'utf8').includes('backupV1Open'));
    expect(offenders).toEqual([]);
  });

  it('the SDK exports no nonce or randomness test hooks', () => {
    const sdk = readFileSync(join(root, 'service/src/sdk.ts'), 'utf8');
    expect(sdk).not.toMatch(/sealBackupArchiveWithNonce|generateRecoveryKeyFrom|backupV1Open/);
  });
});
