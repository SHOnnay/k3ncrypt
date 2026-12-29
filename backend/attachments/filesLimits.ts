import { FILE_LIMITS } from '../../service/src/files/protocol';
import { DAY_MS } from '../db/retention';

const MiB = 1024 * 1024;
/** K3-209 D (ADR 0011 section 5 and owner answers 2 and 3): limits of files created on the files cluster (one 512 MB M0). */
export const SPLIT_LIMITS = Object.freeze({
    MAX_FILE_SIZE: 25 * MiB, MAX_CHUNK_COUNT: 100, MAX_ACTIVE_TRANSFERS: 2, MAX_RECORDS: 32,
    MAX_STORED_BYTES_PER_USER: 60 * MiB, MAX_INCOMPLETE_BYTES_PER_USER: 50 * MiB,
    NEW_ACCOUNT_AGE: 7 * DAY_MS, NEW_ACCOUNT_STORED_BYTES: 25 * MiB,
    GLOBAL_RESERVED_BYTES: 400 * MiB, GLOBAL_DATA_BYTES: 450 * MiB,
});
export const RETENTION_DAYS: readonly unknown[] = Object.freeze([1, 3, 7]);
/** Chunks are stored as binary there, so unlike reservationBytes() this has no base64 factor. */
export const splitReservationBytes = (size: number, count: number): number => size + count * 16 + count * 256 + 16384;
export const splitGeometryAllowed = (c: { fileSize: number; chunkSize: number; chunkCount: number }): boolean => c.fileSize <= SPLIT_LIMITS.MAX_FILE_SIZE && c.chunkSize === FILE_LIMITS.MAX_CHUNK_SIZE && c.chunkCount <= SPLIT_LIMITS.MAX_CHUNK_COUNT;
