/**
 * Test-only until K3-308: opening an archive and parsing typed words. Restore is not offered on the web yet, so this
 * module is not exported from the SDK and no product code imports it. It mirrors Android's BackupArchive.open and
 * RecoveryKey.parse so tests can prove the web files open (and fail closed) exactly as Android expects.
 */
import { fromBase64Url } from '../crypto/base64url';
import { BACKUP_ENTROPY_BYTES, BACKUP_KIND_CODE, BACKUP_MAGIC, BACKUP_NONCE_BYTES, BACKUP_WORD_COUNT, archiveKeyFor, recoveryWordsFor, type BackupKind, type BackupRecord } from './backupV1';
import { BACKUP_WORDS } from './backupWords';

export type ParsedWords =
    | { kind: 'ok'; archiveKey: Uint8Array }
    | { kind: 'unknown-word'; position: number; word: string }
    | { kind: 'wrong-count' }
    | { kind: 'checksum-mismatch' };

/** Words may be typed in any case, with extra spaces or commas, and as their first 4 (or more) letters. */
export const parseRecoveryWords = async (text: string): Promise<ParsedWords> => {
    const typed = text.trim().toLowerCase().split(/[\s,]+/).filter((word) => word.length > 0);
    if (typed.length !== BACKUP_WORD_COUNT) return { kind: 'wrong-count' };
    const indexes: number[] = [];
    for (const [position, word] of typed.entries()) {
        const index = BACKUP_WORDS.findIndex((candidate) => candidate === word || (word.length >= 4 && candidate.startsWith(word) && candidate.slice(0, 4) === word.slice(0, 4)));
        if (index < 0) return { kind: 'unknown-word', position: position + 1, word };
        indexes.push(index);
    }
    const entropy = Uint8Array.from(indexes.slice(0, BACKUP_ENTROPY_BYTES));
    try {
        const words = await recoveryWordsFor(entropy);
        if (words[BACKUP_WORD_COUNT - 1] !== BACKUP_WORDS[indexes[BACKUP_WORD_COUNT - 1]]) return { kind: 'checksum-mismatch' };
        return { kind: 'ok', archiveKey: await archiveKeyFor(entropy) };
    } finally {
        entropy.fill(0);
    }
};

export interface OpenedArchive { kind: BackupKind; createdAt: number; records: BackupRecord[]; }

/** Throws on a wrong key, a damaged file or a file of the other kind. */
export const openBackupArchive = async (bytes: Uint8Array, key: Uint8Array, expected: BackupKind): Promise<OpenedArchive> => {
    const header = BACKUP_MAGIC.byteLength + 1;
    if (bytes.byteLength <= header + BACKUP_NONCE_BYTES + 16 || !BACKUP_MAGIC.every((byte, index) => bytes[index] === byte)) throw new Error('Not a K3NCRYPT backup');
    if (bytes[BACKUP_MAGIC.byteLength] !== BACKUP_KIND_CODE[expected]) throw new Error('This is not the expected backup file');
    let json: Uint8Array;
    try {
        const aesKey = await globalThis.crypto.subtle.importKey('raw', key as BufferSource, { name: 'AES-GCM' }, false, ['decrypt']);
        json = new Uint8Array(await globalThis.crypto.subtle.decrypt({
            name: 'AES-GCM', iv: bytes.slice(header, header + BACKUP_NONCE_BYTES) as BufferSource,
            additionalData: bytes.slice(0, header) as BufferSource, tagLength: 128,
        }, aesKey, bytes.slice(header + BACKUP_NONCE_BYTES) as BufferSource));
    } catch {
        throw new Error('Wrong recovery words or a damaged backup');
    }
    try {
        const value = JSON.parse(new TextDecoder().decode(json)) as { version?: unknown; kind?: unknown; createdAt?: unknown; records?: unknown };
        if (value.version !== 1 || value.kind !== expected || !Number.isSafeInteger(value.createdAt) || !Array.isArray(value.records)) throw new Error('Damaged backup');
        const records = value.records.map((item: unknown) => {
            const record = item as { ns?: unknown; id?: unknown; v?: unknown };
            if (typeof record.ns !== 'string' || typeof record.id !== 'string' || typeof record.v !== 'string') throw new Error('Damaged backup');
            return { ns: record.ns, id: record.id, v: record.v === '' ? new Uint8Array(0) : fromBase64Url(record.v) };
        });
        return { kind: expected, createdAt: value.createdAt as number, records };
    } finally {
        json.fill(0);
    }
};
