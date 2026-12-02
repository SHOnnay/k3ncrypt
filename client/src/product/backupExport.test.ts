import { BrowserSecureStorage } from '../../../service/src/storage/secureVault';
import { MemoryVaultPersistence } from '../../../service/src/storage/persistence';
import { openBackupArchive, parseRecoveryWords } from '../../../service/src/backup/backupV1Open';
import {
  BACKUP_KEY_TYPE, WEB_HISTORY_TYPES, WEB_IDENTITY_KIT_TYPES, WEB_PICKLE_KEY_NAMESPACE, backupKindOf, commitRecoveryKey, confirmationMatches,
  exportBackup, hasRecoveryKey, lastBackupAt, newRecoveryKey, pickConfirmationPositions, type BackupFile, type BackupVault,
} from './backupExport';

const bytes = (text: string): ArrayBuffer => new TextEncoder().encode(text).buffer as ArrayBuffer;
const text = (value: Uint8Array): string => new TextDecoder().decode(value);
const NOW = new Date(2026, 11, 2, 9, 5).getTime();

const seededVault = async (): Promise<BrowserSecureStorage> => {
  const vault = new BrowserSecureStorage(new MemoryVaultPersistence());
  await vault.initializeWithPassphrase('correct horse battery staple');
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

describe('web backup export', () => {
  it('keeps a new key only after 3 words are typed back, and never stores the words', async () => {
    const vault = await seededVault();
    expect(await hasRecoveryKey(vault)).toBe(false);
    const wrong = await newRecoveryKey();
    expect(wrong.askAt).toHaveLength(3);
    await expect(commitRecoveryKey(vault, wrong, ['nope', 'nope', 'nope'])).rejects.toThrow('do not match');
    expect(wrong.archiveKey.every((byte) => byte === 0)).toBe(true);
    expect(await hasRecoveryKey(vault)).toBe(false);

    const pending = await newRecoveryKey();
    const typed = confirmTyped(pending.words, pending.askAt);
    expect(confirmationMatches(pending, typed)).toBe(true);
    await commitRecoveryKey(vault, pending, typed);
    expect(pending.archiveKey.every((byte) => byte === 0)).toBe(true);
    expect(await hasRecoveryKey(vault)).toBe(true);
    expect((await vault.listRecordIds(BACKUP_KEY_TYPE, 10)).recordIds).toEqual(['archive-key']);
  });

  it('refuses to export without a recovery key', async () => {
    await expect(exportBackup(await seededVault(), () => undefined, NOW)).rejects.toThrow('Create a recovery key first.');
  });

  it('exports a dated kit and history that open with the words, with only the listed records', async () => {
    const vault = await seededVault();
    const pending = await newRecoveryKey();
    const words = pending.words.join(' ');
    await commitRecoveryKey(vault, pending, confirmTyped(pending.words, pending.askAt));
    const saved: BackupFile[] = [];
    const names = await exportBackup(vault, (file) => { saved.push({ name: file.name, bytes: file.bytes.slice() }); }, NOW);
    expect(names).toEqual(['k3ncrypt-identity-kit-20261202-0905.k3b', 'k3ncrypt-history-20261202-0905.k3b']);
    expect(await lastBackupAt(vault)).toBe(NOW);

    const parsed = await parseRecoveryWords(words);
    if (parsed.kind !== 'ok') throw new Error('words did not parse');
    const kit = await openBackupArchive(saved[0].bytes, parsed.archiveKey, 'identity-kit');
    const history = await openBackupArchive(saved[1].bytes, parsed.archiveKey, 'history');
    expect(kit.createdAt).toBe(NOW);
    expect(kit.records.map((record) => `${record.ns}|${record.id}`).sort()).toEqual([
      'web:contact-identity|remote-address-1', 'web:pickle-key|local', 'web:product-session|conversations', 'web:vodozemac-account|local',
    ]);
    expect(text(kit.records.find((record) => record.ns === 'web:vodozemac-account')!.v)).toBe('encrypted-account-pickle');
    const pickle = kit.records.find((record) => record.ns === WEB_PICKLE_KEY_NAMESPACE)!.v;
    await vault.withVodozemacPickleKey(async (key) => { expect(Buffer.from(pickle).equals(Buffer.from(key))).toBe(true); });
    expect(history.records.map((record) => `${record.ns}|${record.id}`).sort()).toEqual(['web:product-messages|room-1', 'web:product-unread|all']);
    expect(text(history.records[0].v)).toContain('hello');
    // A kit never opens as history, and the second file is not readable without the words.
    await expect(openBackupArchive(saved[0].bytes, parsed.archiveKey, 'history')).rejects.toThrow();
    const other = await parseRecoveryWords((await newRecoveryKey()).words.join(' '));
    if (other.kind === 'ok') await expect(openBackupArchive(saved[1].bytes, other.archiveKey, 'history')).rejects.toThrow();
  });

  it('does not record a backup when saving a file fails', async () => {
    const vault = await seededVault();
    const pending = await newRecoveryKey();
    await commitRecoveryKey(vault, pending, confirmTyped(pending.words, pending.askAt));
    await expect(exportBackup(vault, () => { throw new Error('disk full'); }, NOW)).rejects.toThrow('disk full');
    expect(await lastBackupAt(vault)).toBeUndefined();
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
      listRecordIds: async (recordType) => ({ recordIds: ['local'], truncated: recordType === truncatedType }),
      withVodozemacPickleKey: async (operation) => operation(new Uint8Array(32).fill(1)),
    });
    await expect(exportBackup(fake('product-messages'), () => undefined, NOW)).rejects.toThrow('Too many saved records');
    expect(handed.length).toBeGreaterThan(0);
    expect(handed.every((value) => value.every((byte) => byte === 0))).toBe(true);
    handed.length = 0;
    await exportBackup(fake(), () => undefined, NOW);
    expect(handed.every((value) => value.every((byte) => byte === 0))).toBe(true);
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
