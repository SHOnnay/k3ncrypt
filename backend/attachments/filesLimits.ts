import { FILE_LIMITS } from '../../service/src/files/protocol';
import { DAY_MS } from '../db/retention';

const MiB = 1024 * 1024;
const MAX_FILE_SIZE = 25 * MiB, MAX_CHUNK_COUNT = MAX_FILE_SIZE / FILE_LIMITS.MAX_CHUNK_SIZE, MAX_ACTIVE_TRANSFERS = 2;
/** Chunks are stored as binary there, so unlike reservationBytes() this has no base64 factor. */
export const splitReservationBytes = (size: number, count: number): number => size + count * 16 + count * 256 + 16384;
/** The owner's quotas mean file sizes; reservations also hold seals, records and the manifest. Allow that overhead for `files` full files. */
const quotaFor = (size: number, files: number): number => size + files * (splitReservationBytes(MAX_FILE_SIZE, MAX_CHUNK_COUNT) - MAX_FILE_SIZE);
const STORED = 60 * MiB, NEW_STORED = 25 * MiB, YOUNG_POOL = 200 * MiB;
/** K3-209 D (ADR 0011 section 5 and owner answers 2 and 3): limits of files created on the files cluster (one 512 MB M0). */
export const SPLIT_LIMITS = Object.freeze({
    MAX_FILE_SIZE, MAX_CHUNK_COUNT, MAX_ACTIVE_TRANSFERS,
    /** Live files. Finished ones only keep a small record for the recipient's "expired" answer and are bounded apart. */
    MAX_RECORDS: 32, MAX_FINISHED_RECORDS: 64,
    MAX_STORED_BYTES_PER_USER: quotaFor(STORED, Math.ceil(STORED / MAX_FILE_SIZE)),
    MAX_INCOMPLETE_BYTES_PER_USER: quotaFor(MAX_ACTIVE_TRANSFERS * MAX_FILE_SIZE, MAX_ACTIVE_TRANSFERS),
    NEW_ACCOUNT_AGE: 7 * DAY_MS, NEW_ACCOUNT_STORED_BYTES: quotaFor(NEW_STORED, Math.ceil(NEW_STORED / MAX_FILE_SIZE)),
    /**
     * Of the 400 MiB, what accounts younger than YOUNG_ACCOUNT_AGE may hold together: signups cannot close file sending for
     * the others. Longer than the quota age, because a few week-old accounts with the full quota would fill the whole space.
     */
    YOUNG_ACCOUNT_AGE: 30 * DAY_MS, GLOBAL_YOUNG_BYTES: quotaFor(YOUNG_POOL, Math.ceil(YOUNG_POOL / MAX_FILE_SIZE)), GLOBAL_RESERVED_BYTES: 400 * MiB, GLOBAL_DATA_BYTES: 450 * MiB,
});
export const RETENTION_DAYS: readonly unknown[] = Object.freeze([1, 3, 7]);
export const splitGeometryAllowed = (c: { fileSize: number; chunkSize: number; chunkCount: number }): boolean => c.fileSize <= SPLIT_LIMITS.MAX_FILE_SIZE && c.chunkSize === FILE_LIMITS.MAX_CHUNK_SIZE && c.chunkCount <= SPLIT_LIMITS.MAX_CHUNK_COUNT;
