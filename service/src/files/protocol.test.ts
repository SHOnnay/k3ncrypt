import { randomUUID } from 'crypto';
import { FILE_LIMITS as L, FILE_PREFIX, b64, parseFileReference, serializeFileReference, validateFileContext, type FileReference } from './protocol';
import { decodeAttachmentManifest, encodeAttachmentManifest } from '../attachments/portableManifest';
const fp = (c: string) => 'K3 ' + Array(10).fill(c.repeat(4)).join(' ') + ' ' + c.repeat(3);
const context = { transferId: randomUUID(), conversationId: randomUUID(), senderParticipantId: randomUUID(), recipientParticipantId: randomUUID(), senderIdentityReference: fp('A'), recipientIdentityReference: fp('B'), fileSize: L.MAX_FILE_SIZE, chunkSize: L.MAX_CHUNK_SIZE, chunkCount: L.MAX_CHUNK_COUNT };
test('safe file/chunk/object geometry is explicit: 8 MiB / 256 KiB = 32 chunks plus one manifest', () => {
    expect(() => validateFileContext(context)).not.toThrow();
    for (const mutation of [{ fileSize: L.MAX_FILE_SIZE + 1, chunkCount: 33 }, { chunkSize: L.MAX_CHUNK_SIZE + 1 }, { chunkCount: 33 }, { chunkCount: 0 }, { chunkIndex: 0 }]) expect(() => validateFileContext({ ...context, ...mutation })).toThrow();
});
test('traversal/absolute/control/reserved/extreme filenames and executable MIME claims are sanitized as metadata', () => {
    for (const filename of ['../secret.txt', '..\\secret.txt', '/absolute', 'C:\\absolute', '\0\nfile', '', 'CON.txt', 'NUL', '\u202eevil.html']) {
        const m = decodeAttachmentManifest(encodeAttachmentManifest({ fileSize: 1, chunkSize: L.MAX_CHUNK_SIZE, chunkCount: 1, createdAt: 1, expiresAt: 1 + L.TRANSFER_EXPIRY, filename, mimeType: 'text/html;script=evil' }));
        expect(m.filename).not.toMatch(/[\\/\u0000-\u001f\u007f\u202e]/u); expect(m.filename).not.toMatch(/^\./); expect([...m.filename].length).toBeLessThanOrEqual(120); expect(m.filename.length).toBeGreaterThan(0); expect(m.mimeType).toBe('application/octet-stream');
    }
    expect(() => encodeAttachmentManifest({ fileSize: 1, chunkSize: L.MAX_CHUNK_SIZE, chunkCount: 1, createdAt: 1, expiresAt: 1 + L.TRANSFER_EXPIRY, filename: 'x'.repeat(4096), mimeType: 'text/plain' })).toThrow();
});
// K3-209 D (ADR 0011): readers accept 1, 3 or 7 days and up to 25 MiB / 100 chunks, always. The relay's main store keeps FILE_LIMITS.
describe('file reference lifetimes and sizes a reader accepts', () => {
    const DAY = 24 * 60 * 60 * 1000; const MiB = 1024 * 1024; const createdAt = 1_700_000_000_000;
    const reference = (lifetime: number, fileSize = 1): FileReference => ({ version: 2, context: { ...context, fileSize, chunkCount: Math.ceil(fileSize / L.MAX_CHUNK_SIZE) }, key: b64(new Uint8Array(32)), createdAt, expiresAt: createdAt + lifetime });
    test.each([1, 3, 7])('%s day(s) is accepted', days => { const r = reference(days * DAY); expect(parseFileReference(serializeFileReference(r))).toEqual(r); });
    test.each([0, DAY - 1, DAY + 1, 2 * DAY, 3 * DAY - 1, 3 * DAY + 1, 4 * DAY, 5 * DAY, 6 * DAY, 7 * DAY - 1, 7 * DAY + 1, 8 * DAY, -DAY, NaN, Infinity])('a lifetime of %s ms is rejected', lifetime => {
        expect(() => parseFileReference(FILE_PREFIX + JSON.stringify(reference(lifetime)))).toThrow('Invalid file reference.');
    });
    test('25 MiB in 100 chunks is accepted and one byte more is rejected', () => {
        const largest = reference(7 * DAY, 25 * MiB); expect(largest.context.chunkCount).toBe(100);
        expect(parseFileReference(serializeFileReference(largest))).toEqual(largest);
        expect(() => serializeFileReference(reference(DAY, 25 * MiB + 1))).toThrow('File exceeds limits.');
    });
    test('a chunk size other than 256 KiB is rejected at any file size', () => {
        const r = reference(DAY, 25 * MiB); expect(() => serializeFileReference({ ...r, context: { ...r.context, chunkSize: 128 * 1024, chunkCount: 200 } })).toThrow('File exceeds limits.');
    });
    test('the main store limits the relay shares with this module stay at 8 MiB / 32 chunks / 1 day', () => {
        expect(L).toMatchObject({ MAX_FILE_SIZE: 8 * MiB, MAX_CHUNK_COUNT: 32, TRANSFER_EXPIRY: DAY });
        expect(() => validateFileContext(reference(DAY, 8 * MiB + 1).context)).toThrow('File exceeds limits.');
    });
});
