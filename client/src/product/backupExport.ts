import {
  BrowserSecureStorage, VAULT_DATABASE_NAME, VAULT_METADATA_KEY, VAULT_METADATA_STORE, backupFileName, generateRecoveryKey, isZeroKey, sealBackupArchive,
  type BackupKind, type BackupRecord,
} from '@chat-e2ee/service';
import type { SecureRecordUpdate } from '../../../service/src/core/contracts';

/**
 * Backup v1 export on the web (docs/design/BACKUP_V1.md). The archive format is Android's, byte for byte; the records
 * are this browser's vault records, opened with the vault key and sealed again under the archive key. Restore on the
 * web stays hidden until K3-308.
 */

/** The vault calls the export needs. Only this module sees it; the UI gets the narrow WebBackup below. */
export interface BackupVault {
  read(recordType: string, recordId: string): Promise<ArrayBuffer | undefined>;
  write(recordType: string, recordId: string, value: ArrayBuffer): Promise<void>;
  compareAndSwapRecords(updates: readonly SecureRecordUpdate[]): Promise<boolean>;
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

/** What the UI holds for a new key: the words to show and the positions to ask. The archive key stays in this module. */
export interface PendingRecoveryKey { readonly words: readonly string[]; readonly askAt: readonly number[]; wipe(): void; }
/** A new key with its archive key. Lives only in memory until the person types back 3 of its words. */
export interface RecoveryKeyMaterial extends PendingRecoveryKey { readonly archiveKey: Uint8Array; }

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

export const newRecoveryKey = async (): Promise<RecoveryKeyMaterial> => {
  const key = await generateRecoveryKey();
  return { words: Object.freeze([...key.words]), askAt: Object.freeze(pickConfirmationPositions()), archiveKey: key.archiveKey, wipe: () => key.archiveKey.fill(0) };
};

export const confirmationMatches = (pending: PendingRecoveryKey, typed: readonly string[]): boolean =>
  typed.length === pending.askAt.length && pending.askAt.every((position, index) => typed[index].trim().toLowerCase() === pending.words[position]);

export class RecoveryKeyNotSavedError extends Error {
  constructor() { super('The recovery key could not be saved. Start again for new words.'); }
}

/**
 * Called only after the 3-word check passed. The words themselves are never stored. The new key and a cleared "Last
 * backup" are written in one atomic step: files made with an older key do not count as a backup under this one, and a
 * failed write leaves the old key and its date as they were. The key is wiped once saved, and also when saving fails
 * (the caller must then start again with new words; a wiped key is never reused).
 */
export const commitRecoveryKey = async (vault: BackupVault, pending: RecoveryKeyMaterial, typed: readonly string[]): Promise<void> => {
  if (!confirmationMatches(pending, typed)) throw new Error('Those words do not match.');
  if (pending.archiveKey.byteLength !== 32 || isZeroKey(pending.archiveKey)) throw new RecoveryKeyNotSavedError();
  const copy = toBuffer(pending.archiveKey);
  try {
    const [keyBefore, lastBefore] = await Promise.all([vault.read(BACKUP_KEY_TYPE, ARCHIVE_KEY_ID), vault.read(BACKUP_KEY_TYPE, LAST_EXPORT_ID)]);
    const saved = await vault.compareAndSwapRecords([
      { recordType: BACKUP_KEY_TYPE, recordId: ARCHIVE_KEY_ID, expected: keyBefore, next: copy },
      // "0" reads as never backed up (lastBackupAt accepts positive times only).
      { recordType: BACKUP_KEY_TYPE, recordId: LAST_EXPORT_ID, expected: lastBefore, next: toBuffer(new TextEncoder().encode('0')) },
    ]);
    if (keyBefore) new Uint8Array(keyBefore).fill(0);
    if (!saved) throw new RecoveryKeyNotSavedError();
  } catch {
    throw new RecoveryKeyNotSavedError();
  } finally {
    new Uint8Array(copy).fill(0);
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
/** Sealed files made in memory, not yet counted as a backup until the person shows they saved both. */
export interface PreparedBackup { readonly at: number; readonly files: readonly BackupFile[]; }

/**
 * Builds both sealed files in memory. Plain record bytes exist only inside this call and are wiped afterwards; only
 * sealed archives leave it. Nothing is recorded here: see confirmSavedBackup.
 */
export const buildBackup = async (vault: BackupVault, now: number = Date.now()): Promise<PreparedBackup> => {
  const stored = await vault.read(BACKUP_KEY_TYPE, ARCHIVE_KEY_ID);
  if (!stored) throw new Error('Create a recovery key first.');
  const key = new Uint8Array(stored);
  const kit: BackupRecord[] = [];
  const history: BackupRecord[] = [];
  try {
    if (key.byteLength !== 32 || isZeroKey(key)) throw new Error('The saved recovery key is damaged. Make a new recovery key.');
    await readAll(vault, WEB_IDENTITY_KIT_TYPES, kit);
    if (!kit.some((record) => record.ns === `${WEB_NAMESPACE_PREFIX}vodozemac-account`)) throw new Error('This browser has no account to back up.');
    await vault.withVodozemacPickleKey(async (pickleKey) => { kit.push({ ns: WEB_PICKLE_KEY_NAMESPACE, id: 'local', v: pickleKey.slice() }); });
    await readAll(vault, WEB_HISTORY_TYPES, history);
    return Object.freeze({ at: now, files: Object.freeze([
      { name: backupFileName('identity-kit', now), bytes: await sealBackupArchive('identity-kit', kit, now, key) },
      { name: backupFileName('history', now), bytes: await sealBackupArchive('history', history, now, key) },
    ]) });
  } finally {
    key.fill(0);
    for (const record of [...kit, ...history]) record.v.fill(0);
  }
};

const sameBytes = (left: Uint8Array, right: Uint8Array): boolean => left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);

/**
 * A download can be blocked or cancelled without the page knowing. "Last backup" is recorded only when the person
 * picks both files back and each is byte for byte the sealed file made here (no decryption is needed for that).
 */
export const confirmSavedBackup = async (vault: BackupVault, prepared: PreparedBackup, picked: readonly Uint8Array[]): Promise<boolean> => {
  if (!prepared.files.every((file) => picked.some((bytes) => sameBytes(bytes, file.bytes)))) return false;
  await vault.write(BACKUP_KEY_TYPE, LAST_EXPORT_ID, toBuffer(new TextEncoder().encode(String(prepared.at))));
  return true;
};

/** Browser save: one Blob download per click. The object URL is revoked once the browser has had time to start. */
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
    // The blob holds only the sealed archive.
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
};

type VaultPersistence = ConstructorParameters<typeof BrowserSecureStorage>[0];

/** Reads the wrapped-key metadata once and closes the connection. Never creates the database. */
const readVaultMetadataOnce = (): Promise<string | undefined> => new Promise((resolve, reject) => {
  const request = indexedDB.open(VAULT_DATABASE_NAME);
  request.onupgradeneeded = () => request.transaction?.abort();
  request.onerror = () => resolve(undefined);
  request.onsuccess = () => {
    const database = request.result;
    if (!database.objectStoreNames.contains(VAULT_METADATA_STORE)) { database.close(); resolve(undefined); return; }
    const get = database.transaction(VAULT_METADATA_STORE, 'readonly').objectStore(VAULT_METADATA_STORE).get(VAULT_METADATA_KEY);
    get.onsuccess = () => { database.close(); resolve(typeof get.result === 'string' ? get.result : undefined); };
    get.onerror = () => { database.close(); reject(get.error ?? new Error('Vault metadata unavailable.')); };
  };
});

/**
 * Re-authentication before words are shown or files are made (Android asks for the screen lock again). A separate,
 * read-only vault handle unlocks with the typed passphrase and is locked at once; the open vault is never touched.
 */
export const checkVaultPassphrase = async (secret: string, loadMetadata: () => Promise<string | undefined> = readVaultMetadataOnce): Promise<boolean> => {
  const metadata = await loadMetadata();
  if (!metadata) return false;
  const refuse = async (): Promise<never> => { throw new Error('Read-only vault handle.'); };
  const persistence: VaultPersistence = { loadMetadata: async () => metadata, saveMetadata: refuse, readRecord: refuse, writeRecord: refuse, deleteRecord: refuse };
  const probe = new BrowserSecureStorage(persistence);
  try { await probe.unlock(secret); return true; } catch { return false; } finally { probe.lock(); }
};

/** The narrow backup surface the UI receives (never the vault itself). */
export interface WebBackup {
  hasKey(): Promise<boolean>;
  lastBackupAt(): Promise<number | undefined>;
  newKey(): Promise<PendingRecoveryKey>;
  commit(pending: PendingRecoveryKey, typed: readonly string[]): Promise<void>;
  build(): Promise<PreparedBackup>;
  confirmSaved(prepared: PreparedBackup, picked: readonly Uint8Array[]): Promise<boolean>;
}

/**
 * The UI gets handles only: a pending key without its archive key, and prepared backups this surface made. commit()
 * and confirmSaved() refuse anything they did not hand out, and each pending key can be committed once.
 */
export const createWebBackup = (vault: BackupVault): WebBackup => {
  const pendingKeys = new WeakMap<PendingRecoveryKey, RecoveryKeyMaterial>();
  const preparedBackups = new WeakSet<PreparedBackup>();
  return Object.freeze({
    hasKey: () => hasRecoveryKey(vault),
    lastBackupAt: () => lastBackupAt(vault),
    newKey: async () => {
      const material = await newRecoveryKey();
      const handle: PendingRecoveryKey = Object.freeze({ words: material.words, askAt: material.askAt, wipe: () => { material.wipe(); pendingKeys.delete(handle); } });
      pendingKeys.set(handle, material);
      return handle;
    },
    commit: async (pending: PendingRecoveryKey, typed: readonly string[]) => {
      const material = pendingKeys.get(pending);
      if (!material) throw new RecoveryKeyNotSavedError();
      if (!confirmationMatches(material, typed)) throw new Error('Those words do not match.');
      pendingKeys.delete(pending);
      await commitRecoveryKey(vault, material, typed);
    },
    build: async () => {
      const prepared = await buildBackup(vault);
      preparedBackups.add(prepared);
      return prepared;
    },
    confirmSaved: async (prepared: PreparedBackup, picked: readonly Uint8Array[]) => {
      if (!preparedBackups.has(prepared)) return false;
      const confirmed = await confirmSavedBackup(vault, prepared, picked);
      if (confirmed) preparedBackups.delete(prepared);
      return confirmed;
    },
  });
};
