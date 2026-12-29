import { fileDownloadForReference, fileTransferCopy } from './fileTransferCopy';

describe('file transfer wording', () => {
  it('translates protocol phases to progress a person can follow', () => {
    expect(fileTransferCopy({ phase: 'Uploading', bytes: 25, total: 100, filename: 'photo.jpg' })).toEqual({ label: 'photo.jpg · Sending… 25%', progress: 25, active: true });
    expect(fileTransferCopy({ phase: 'Verifying', bytes: 100, total: 100 })).toEqual({ label: 'Checking received file… 100%', progress: 100, active: true });
    expect(fileTransferCopy({ phase: 'Complete', bytes: 100, total: 100 }).label).toBe('Ready to save');
  });

  it('uses bounded, actionable failure language without exposing internal errors', () => {
    expect(fileTransferCopy({ phase: 'Failed', bytes: 0, total: 100, failure: 'attachment:create request-failed' }).label).toBe('Could not connect. Check your connection and retry in this session.');
    expect(fileTransferCopy({ phase: 'Failed', bytes: 0, total: 100, failure: 'Rate limit exceeded.' }).label).toBe('The file service is busy. Wait a moment, then retry this transfer.');
    expect(fileTransferCopy({ phase: 'Failed', bytes: 0, total: 100, failure: 'Sealed file cache was lost.' }).label).toContain('original file');
  });

  it('preserves an explicit admission-rate failure when no transfer was allocated', () => {
    expect(fileTransferCopy({ phase: 'Failed', bytes: 0, total: 100, failure: 'File transfer failed. Select the file again to restart.', diagnosticCode: 'FILE_RATE_LIMITED' }).label)
      .toBe('The file service is busy. Wait a moment, then retry this transfer.');
    expect(fileTransferCopy({ phase: 'Failed', bytes: 0, total: 100, failure: 'File storage quota reached.', diagnosticCode: 'FILE_QUOTA_EXCEEDED' }).label)
      .toContain('older files expire');
  });

  it('distinguishes server quota, generic failure, restart and idle', () => {
    expect(fileTransferCopy({ phase: 'Idle', bytes: 0, total: 0 }).label).toBe('');
    expect(fileTransferCopy({ phase: 'Failed', bytes: 0, total: 0, failure: 'File storage quota reached.' }).label).toContain('older files expire');
    expect(fileTransferCopy({ phase: 'Failed', bytes: 0, total: 0, failure: 'File transfer failed. Select the file again to restart.' }).label).toContain('Couldn’t send');
    expect(fileTransferCopy({ phase: 'RestartRequired', bytes: 0, total: 0 }).label).toContain('original file');
  });

  it('does not display bytes, transfer phases, or transfer identifiers', () => {
    const copy = fileTransferCopy({ phase: 'Downloading', bytes: 25, total: 100, filename: 'photo.jpg' });
    expect(copy.label).toBe('photo.jpg · Downloading… 25%');
    expect(copy.label).not.toMatch(/25\/100|k3ncrypt-file|transferid/i);
  });

  it('only projects download progress onto the matching file reference', () => {
    const download = { reference: 'file-reference-a', transfer: { phase: 'Downloading' as const, bytes: 25, total: 100 } };
    expect(fileDownloadForReference(download, 'file-reference-a')).toBe(download.transfer);
    expect(fileDownloadForReference(download, 'file-reference-b')).toBeUndefined();
    expect(fileDownloadForReference(undefined, 'file-reference-a')).toBeUndefined();
  });
});

it('keeps fixed service and authorization failures distinct from storage and verification', () => {
  expect(fileTransferCopy({ phase: 'Failed', bytes: 0, total: 0, diagnosticCode: 'FILE_SERVICE_UNAVAILABLE' })).toMatchObject({ label: 'The file service is temporarily unavailable. Try again later.', active: false });
  expect(fileTransferCopy({ phase: 'Failed', bytes: 0, total: 0, diagnosticCode: 'FILE_AUTHORIZATION_FAILED' })).toMatchObject({ label: 'This file request is not authorized. Reopen the conversation before retrying.', active: false });
});

// K3-209 D: what the sender reads when the relay answers quota or limits.
describe('quota and limits wording', () => {
  const failed = (extra: object) => fileTransferCopy({ phase: 'Failed', bytes: 0, total: 1, ...extra }).label;
  it('says when file space frees, when the relay told us', () => {
    const retryAt = Date.UTC(2026, 11, 30, 9, 5);
    const time = new Date(retryAt).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    expect(failed({ diagnosticCode: 'FILE_QUOTA_EXCEEDED', retryAt })).toBe(`File space is full right now. Try again after ${time}.`);
  });
  it('says what to do when the relay refuses the size, and does not blame the size of a small file', () => {
    expect(failed({ diagnosticCode: 'FILE_LIMITS_REFUSED', total: 8 * 1024 * 1024 + 1 })).toBe('Files over 8 MiB can’t be sent right now. Choose a smaller file.');
    expect(failed({ diagnosticCode: 'FILE_LIMITS_REFUSED', total: 8 * 1024 * 1024 })).toBe('The file service did not accept this file. Try again later.');
  });
  it('names the limit in force', () => {
    expect(failed({ failure: 'File must be between 1 byte and 8 MiB.' })).toBe('Files must be 8 MiB or smaller.');
    expect(failed({ failure: 'File must be between 1 byte and 25 MiB.' })).toBe('Files must be 25 MiB or smaller.');
  });
});
