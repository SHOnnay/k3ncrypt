import { BrowserSecureStorage, IndexedDbVaultPersistence, backupFileName, generateRecoveryKey, sealBackupArchive, type BackupKind, type BackupRecord } from '@chat-e2ee/service';

/**
 * Backup v1 export on the web (docs/design/BACKUP_V1.md). The archive format is Android's, byte for byte; the records
 * are this browser's vault records, opened with the vault key and sealed again under the archive key. Restore on the
 * web stays hidden until K3-308.
 */
export interface BackupVault {
  read(recordType: string, recordId: string): Promise<ArrayBuffer | undefined>;
  write(recordType: string, recordId: string, value: ArrayBuffer): Promise<void>;
  listRecordIds(recordType: string, limit: number): Promise<{ recordIds: string[]; truncated: boolean }>;
  withVodozemacPickleKey<T>(operation: (key: Uint8Array) => Promise<T>): Promise<T>;
}

/**
 * Web vault record types in each file. Anything not listed is never exported: Olm sessions and their indexes, commit
 * markers, outboxes, prekey publication, session audit/renewal/repair state, device lifecycle, sync and recovery
 * runtime, group state, app settings and the backup key itself.
 */
export const WEB_IDENTITY_KIT_TYPES: readonly string[] = Object.freeze([
  'vodozemac-account', 'device-account-binding', 'product-profile', 'product-remote-profile', 'product-session',
  'conversation-protocol', 'contact-identity', 'contact-trust-reset', 'room-message-version-floor',
]);
export const WEB_HISTORY_TYPES: readonly string[] = Object.freeze([
  'product-messages', 'product-file-details', 'product-muted-chats', 'product-unread',
  'modern-seen', 'modern-seen-m1-v1', 'modern-seen-room-message-v1', 'conversation-join-introduction-seen',
]);

/** Web records carry this prefix in the archive so an Android restore never takes them for its own namespaces. */
export const WEB_NAMESPACE_PREFIX = 'web:';
/** The vodozemac pickle key, as Android's kit carries "pickle-key": the account pickle is useless without it. */
export const WEB_PICKLE_KEY_NAMESPACE = `${WEB_NAMESPACE_PREFIX}pickle-key`;
export const BACKUP_KEY_TYPE = 'backup-key-v1';
const ARCHIVE_KEY_ID = 'archive-key';
const LAST_EXPORT_ID = 'last-export';
const LIST_LIMIT = 1000;

export const backupKindOf = (recordType: string): BackupKind | undefined =>
  WEB_IDENTITY_KIT_TYPES.includes(recordType) ? 'identity-kit' : WEB_HISTORY_TYPES.includes(recordType) ? 'history' : undefined;

const toBuffer = (bytes: Uint8Array): ArrayBuffer => bytes.slice().buffer as ArrayBuffer;

export const hasRecoveryKey = async (vault: BackupVault): Promise<boolean> => (await vault.read(BACKUP_KEY_TYPE, ARCHIVE_KEY_ID)) !== undefined;

export const lastBackupAt = async (vault: BackupVault): Promise<number | undefined> => {
  const bytes = await vault.read(BACKUP_KEY_TYPE, LAST_EXPORT_ID);
  const value = bytes ? Number(new TextDecoder().decode(bytes)) : NaN;
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
};

/** A new key lives only in memory until the person types back 3 of its words; leaving the page wipes it. */
export interface PendingRecoveryKey { readonly words: readonly string[]; readonly askAt: readonly number[]; wipe(): void; readonly archiveKey: Uint8Array; }

/** Three different word positions (0-based, sorted), chosen with the system random generator. */
export const pickConfirmationPositions = (random: (bytes: Uint32Array) => Uint32Array = (bytes) => globalThis.crypto.getRandomValues(bytes)): number[] => {
  const chosen = new Set<number>();
  const draw = new Uint32Array(1);
  while (chosen.size < 3) {
    random(draw);
    // 24 does not divide 2^32 evenly; drop the top sliver so every position is equally likely.
    if (draw[0] < Math.floor(0x1_0000_0000 / 24) * 24) chosen.add(draw[0] % 24);
  }
  return [...chosen].sort((left, right) => left - right);
};

export const newRecoveryKey = async (): Promise<PendingRecoveryKey> => {
  const key = await generateRecoveryKey();
  return { words: Object.freeze([...key.words]), askAt: Object.freeze(pickConfirmationPositions()), archiveKey: key.archiveKey, wipe: () => key.archiveKey.fill(0) };
};

export const confirmationMatches = (pending: PendingRecoveryKey, typed: readonly string[]): boolean =>
  typed.length === pending.askAt.length && pending.askAt.every((position, index) => typed[index].trim().toLowerCase() === pending.words[position]);

/** Called only after the 3-word check passed. Older backups keep their old words; the words themselves are never stored. */
export const commitRecoveryKey = async (vault: BackupVault, pending: PendingRecoveryKey, typed: readonly string[]): Promise<void> => {
  try {
    if (!confirmationMatches(pending, typed)) throw new Error('Those words do not match.');
    const copy = toBuffer(pending.archiveKey);
    try { await vault.write(BACKUP_KEY_TYPE, ARCHIVE_KEY_ID, copy); } finally { new Uint8Array(copy).fill(0); }
  } finally {
    pending.wipe();
  }
};

const readAll = async (vault: BackupVault, recordTypes: readonly string[], into: BackupRecord[]): Promise<void> => {
  for (const recordType of recordTypes) {
    const { recordIds, truncated } = await vault.listRecordIds(recordType, LIST_LIMIT);
    // Fail closed: a backup that silently leaves records out would be worse than none.
    if (truncated) throw new Error('Too many saved records to back up in one file.');
    for (const recordId of [...recordIds].sort()) {
      const value = await vault.read(recordType, recordId);
      if (value !== undefined) into.push({ ns: `${WEB_NAMESPACE_PREFIX}${recordType}`, id: recordId, v: new Uint8Array(value) });
    }
  }
};

export interface BackupFile { name: string; bytes: Uint8Array; }

/**
 * Builds both files in memory and hands each to `save` (a Blob download in the browser). Plain record bytes exist only
 * inside this call and are wiped afterwards; only sealed archives leave it. Records "Last backup" after both are saved.
 */
export const exportBackup = async (vault: BackupVault, save: (file: BackupFile) => Promise<void> | void, now: number = Date.now()): Promise<string[]> => {
  const stored = await vault.read(BACKUP_KEY_TYPE, ARCHIVE_KEY_ID);
  if (!stored) throw new Error('Create a recovery key first.');
  const key = new Uint8Array(stored);
  const kit: BackupRecord[] = [];
  const history: BackupRecord[] = [];
  try {
    if (key.byteLength !== 32) throw new Error('The saved recovery key is damaged.');
    await readAll(vault, WEB_IDENTITY_KIT_TYPES, kit);
    if (!kit.some((record) => record.ns === `${WEB_NAMESPACE_PREFIX}vodozemac-account`)) throw new Error('This browser has no account to back up.');
    await vault.withVodozemacPickleKey(async (pickleKey) => { kit.push({ ns: WEB_PICKLE_KEY_NAMESPACE, id: 'local', v: pickleKey.slice() }); });
    await readAll(vault, WEB_HISTORY_TYPES, history);
    const files: BackupFile[] = [
      { name: backupFileName('identity-kit', now), bytes: await sealBackupArchive('identity-kit', kit, now, key) },
      { name: backupFileName('history', now), bytes: await sealBackupArchive('history', history, now, key) },
    ];
    for (const file of files) await save(file);
    await vault.write(BACKUP_KEY_TYPE, LAST_EXPORT_ID, toBuffer(new TextEncoder().encode(String(now))));
    return files.map((file) => file.name);
  } finally {
    key.fill(0);
    new Uint8Array(stored).fill(0);
    for (const record of [...kit, ...history]) record.v.fill(0);
  }
};

/** Browser save: a Blob download per file. The object URL is revoked right after the click. */
export const downloadBackupFile = (file: BackupFile): void => {
  const url = URL.createObjectURL(new Blob([file.bytes as BlobPart], { type: 'application/octet-stream' }));
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = file.name;
    link.rel = 'noopener';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    // Late enough for the browser to start the download; the blob holds only the sealed archive.
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
};

/**
 * Re-authentication before words are shown or files are made (Android asks for the screen lock again). A separate vault
 * handle unlocks with the typed passphrase and is locked at once; the open vault is never touched.
 */
export const checkVaultPassphrase = async (secret: string): Promise<boolean> => {
  const probe = new BrowserSecureStorage(new IndexedDbVaultPersistence());
  try { await probe.unlock(secret); return true; } catch { return false; } finally { probe.lock(); }
};
