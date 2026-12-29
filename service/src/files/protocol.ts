import { encodeAttachmentContext, type AttachmentAuthenticatedContext } from '../attachments/portableContext';
import type { AttachmentCiphertext } from '../attachments/portableAead';
export const FILE_LIMITS = Object.freeze({ MAX_FILE_SIZE: 8 * 1024 * 1024, MAX_CHUNK_SIZE: 256 * 1024, MAX_CHUNK_COUNT: 32, MAX_METADATA_SIZE: 2048, MAX_ACTIVE_TRANSFERS: 2, MAX_STORED_BYTES_PER_USER: 12 * 1024 * 1024, MAX_INCOMPLETE_BYTES_PER_USER: 12 * 1024 * 1024, MAX_RECORDS: 32, TRANSFER_EXPIRY: 24 * 60 * 60 * 1000 });
/**
 * K3-209 D (ADR 0011): what every reader accepts, and what a sender may use when the larger-file writer is on. FILE_LIMITS
 * above stays the 8 MiB / 1 day default, and the relay's main store uses it.
 */
export const LARGE_FILE_LIMITS = Object.freeze({ MAX_FILE_SIZE: 25 * 1024 * 1024, MAX_CHUNK_COUNT: 100 });
export const FILE_RETENTION_DAYS = Object.freeze([1, 3, 7] as const);
export type FileRetentionDays = typeof FILE_RETENTION_DAYS[number];
/** How long a file lives on the relay when its sender keeps it this many days. */
export const fileLifetime = (days: FileRetentionDays): number => days * FILE_LIMITS.TRANSFER_EXPIRY;
export const FILE_PREFIX = 'k3ncrypt-file-v2:';
export type FileBinding = Pick<AttachmentAuthenticatedContext, 'conversationId' | 'senderParticipantId' | 'recipientParticipantId' | 'senderIdentityReference' | 'recipientIdentityReference'>;
export interface FileReference { version: 2; context: AttachmentAuthenticatedContext; key: string; createdAt: number; expiresAt: number; }
export interface WireObject { nonce: string; ciphertext: string; }
export interface FileStatus { version: 2; context: AttachmentAuthenticatedContext; createdAt: number; expiresAt: number; state: 'incomplete' | 'available' | 'canceled' | 'expired'; indices: number[]; manifest?: WireObject; }
// K3-208: the relay (Node) uses its native base64url codec; byte-for-byte the same text as the browser path below,
// which stays for the web client. On a 0.1-CPU host the JS path cost ~1.1 s per 256 KiB chunk.
type NodeBuffer = { from(v: ArrayBufferLike | string, a?: number | string, b?: number): { toString(e: string): string; length: number; buffer: ArrayBufferLike; byteOffset: number } };
const nodeBuffer = (globalThis as { Buffer?: NodeBuffer }).Buffer;
export const b64 = (value: Uint8Array): string => {
    if (nodeBuffer) return nodeBuffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64url');
    let s = ''; for (const n of value) s += String.fromCharCode(n); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
export const unb64 = (s: string, max: number): Uint8Array => {
    if (typeof s !== 'string' || s.length > Math.ceil(max * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(s)) throw new Error('Invalid file object.');
    let value: Uint8Array;
    if (nodeBuffer) { const decoded = nodeBuffer.from(s, 'base64url'); value = new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.length).slice(); }
    else value = Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0));
    // Length 1 mod 4 is never valid base64; atob throws for it, Node would silently drop the character.
    if (s.length % 4 === 1) throw new Error('Invalid file object.');
    if (value.length > max || b64(value) !== s) throw new Error('Invalid file object.'); return value;
};
export const wire = (v: AttachmentCiphertext): WireObject => ({ nonce: b64(v.nonce), ciphertext: b64(v.ciphertext) });
export const sealed = (v: WireObject, max: number): AttachmentCiphertext => { exact(v, ['nonce', 'ciphertext']); const nonce = unb64(v.nonce, 12); const ciphertext = unb64(v.ciphertext, max); if (nonce.length !== 12 || ciphertext.length < 16) throw new Error('Invalid file object.'); return { nonce, ciphertext }; };
export function exact(value: unknown, keys: string[]): asserts value is Record<string, unknown> { if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join() !== [...keys].sort().join()) throw new Error('Invalid file protocol.'); }
const validateGeometry = (c: AttachmentAuthenticatedContext, limits: { MAX_FILE_SIZE: number; MAX_CHUNK_COUNT: number }): void => { exact(c, ['transferId', 'conversationId', 'senderParticipantId', 'recipientParticipantId', 'senderIdentityReference', 'recipientIdentityReference', 'fileSize', 'chunkSize', 'chunkCount']); encodeAttachmentContext('manifest', c); if (c.fileSize > limits.MAX_FILE_SIZE || c.chunkSize !== FILE_LIMITS.MAX_CHUNK_SIZE || c.chunkCount > limits.MAX_CHUNK_COUNT) throw new Error('File exceeds limits.'); };
export const validateFileContext = (c: AttachmentAuthenticatedContext): void => validateGeometry(c, FILE_LIMITS);
export const serializeFileReference = (r: FileReference): string => { validateFileReference(r); return FILE_PREFIX + JSON.stringify(r); };
export const validateFileReference = (r: FileReference): void => { exact(r, ['version', 'context', 'key', 'createdAt', 'expiresAt']); if (r.version !== 2) throw new Error('Unsupported file version.'); validateGeometry(r.context, LARGE_FILE_LIMITS); if (unb64(r.key, 32).length !== 32 || !Number.isSafeInteger(r.createdAt) || r.createdAt < 0 || !FILE_RETENTION_DAYS.some(days => r.expiresAt === r.createdAt + fileLifetime(days))) throw new Error('Invalid file reference.'); };
export const parseFileReference = (text: string): FileReference => { if (!text.startsWith(FILE_PREFIX) || text.length > 4096) throw new Error('Unsupported file version.'); const r = JSON.parse(text.slice(FILE_PREFIX.length)) as FileReference; validateFileReference(r); return r; };
export const sameBinding = (a: FileBinding, b: FileBinding): boolean => a.conversationId === b.conversationId && a.senderParticipantId === b.senderParticipantId && a.recipientParticipantId === b.recipientParticipantId && a.senderIdentityReference === b.senderIdentityReference && a.recipientIdentityReference === b.recipientIdentityReference;
/** Encoded BSON payload plus conservative fixed per-object/record overhead; always reserved before storage. */
export const reservationBytes = (size: number, count: number): number => Math.ceil((size + count * 16) * 4 / 3) + count * 256 + 16384;
