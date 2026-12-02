/**
 * Backup v1 (K3-303/304), see docs/design/BACKUP_V1.md. Pure format code, byte-compatible with Android's Backup.kt:
 * the random 24-word recovery key, the archive key derivation and the sealed archive file. The recovery key is never
 * derived from the passphrase, a PIN or anything typed.
 */
import { toBase64Url } from '../crypto/base64url';
import { BACKUP_WORDS } from './backupWords';

export const BACKUP_ENTROPY_BYTES = 23;
export const BACKUP_WORD_COUNT = 24;
export const BACKUP_MAGIC = new Uint8Array([0x4b, 0x33, 0x42, 0x31]); // "K3B1"
export const BACKUP_NONCE_BYTES = 12;
const HKDF_SALT = new TextEncoder().encode('K3NCRYPT/backup/v1');
const HKDF_INFO = new TextEncoder().encode('archive-key');

export type BackupKind = 'identity-kit' | 'history';
export const BACKUP_KIND_CODE: Readonly<Record<BackupKind, number>> = Object.freeze({ 'identity-kit': 1, history: 2 });

/** One vault record in an archive: namespace, record id and the record's plain bytes. */
export interface BackupRecord { ns: string; id: string; v: Uint8Array; }

const subtle = (): SubtleCrypto => {
    if (!globalThis.crypto?.subtle) throw new Error('WebCrypto is required for backups.');
    return globalThis.crypto.subtle;
};

const checksum = async (entropy: Uint8Array): Promise<number> =>
    new Uint8Array(await subtle().digest('SHA-256', entropy as BufferSource))[0];

/** The words for 23 entropy bytes: one word per byte, then byte 0 of SHA-256(entropy) as the 24th word. */
export const recoveryWordsFor = async (entropy: Uint8Array): Promise<string[]> => {
    if (entropy.byteLength !== BACKUP_ENTROPY_BYTES) throw new Error('Recovery key entropy must be 23 bytes.');
    return [...Array.from(entropy, (byte) => BACKUP_WORDS[byte]), BACKUP_WORDS[await checksum(entropy)]];
};

/** archiveKey = HKDF-SHA256(ikm = entropy, salt = "K3NCRYPT/backup/v1", info = "archive-key", 32 bytes). */
export const archiveKeyFor = async (entropy: Uint8Array): Promise<Uint8Array> => {
    if (entropy.byteLength !== BACKUP_ENTROPY_BYTES) throw new Error('Recovery key entropy must be 23 bytes.');
    const ikm = await subtle().importKey('raw', entropy as BufferSource, 'HKDF', false, ['deriveBits']);
    return new Uint8Array(await subtle().deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT as BufferSource, info: HKDF_INFO as BufferSource }, ikm, 256));
};

/** A freshly made recovery key: the words to show once and the derived archive key. The entropy is wiped. */
export interface NewRecoveryKey { words: string[]; archiveKey: Uint8Array; }

export const generateRecoveryKey = async (random: (bytes: Uint8Array) => Uint8Array = (bytes) => globalThis.crypto.getRandomValues(bytes)): Promise<NewRecoveryKey> => {
    const entropy = random(new Uint8Array(BACKUP_ENTROPY_BYTES));
    try {
        return { words: await recoveryWordsFor(entropy), archiveKey: await archiveKeyFor(entropy) };
    } finally {
        entropy.fill(0);
    }
};

/**
 * "K3B1" | kind | 12-byte nonce | AES-256-GCM(key, nonce, json, aad = "K3B1" | kind). The JSON is
 * { version: 1, kind, createdAt, records: [{ ns, id, v: base64url }] } in exactly this key order (same bytes as Android).
 */
export const sealBackupArchive = async (kind: BackupKind, records: readonly BackupRecord[], createdAt: number, key: Uint8Array,
    nonce: Uint8Array = globalThis.crypto.getRandomValues(new Uint8Array(BACKUP_NONCE_BYTES))): Promise<Uint8Array> => {
    if (key.byteLength !== 32 || nonce.byteLength !== BACKUP_NONCE_BYTES) throw new Error('Invalid backup key or nonce.');
    if (!Number.isSafeInteger(createdAt) || createdAt < 0) throw new Error('Invalid backup time.');
    const aad = new Uint8Array([...BACKUP_MAGIC, BACKUP_KIND_CODE[kind]]);
    const json = new TextEncoder().encode(JSON.stringify({
        version: 1, kind, createdAt,
        records: records.map((record) => ({ ns: record.ns, id: record.id, v: toBase64Url(record.v) })),
    }));
    try {
        const aesKey = await subtle().importKey('raw', key as BufferSource, { name: 'AES-GCM' }, false, ['encrypt']);
        const sealed = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv: nonce as BufferSource, additionalData: aad as BufferSource, tagLength: 128 }, aesKey, json as BufferSource));
        const out = new Uint8Array(aad.byteLength + nonce.byteLength + sealed.byteLength);
        out.set(aad, 0); out.set(nonce, aad.byteLength); out.set(sealed, aad.byteLength + nonce.byteLength);
        return out;
    } finally {
        json.fill(0);
    }
};

/** Dated names, like Android: a new export never overwrites an earlier kit. Local time, yyyyMMdd-HHmm. */
export const backupFileName = (kind: BackupKind, at: number): string => {
    const date = new Date(at);
    const two = (value: number) => String(value).padStart(2, '0');
    const stamp = `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}`;
    return kind === 'identity-kit' ? `k3ncrypt-identity-kit-${stamp}.k3b` : `k3ncrypt-history-${stamp}.k3b`;
};
