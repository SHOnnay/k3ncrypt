import { FILE_LIMITS } from '../../../service/src/files/protocol';
import type { FileProgress } from '../../../service/src/files/state';

export interface FileTransferCopy {
  label: string;
  progress?: number;
  active: boolean;
}

export interface ScopedFileDownload {
  reference: string;
  transfer: FileProgress;
}

export const fileDownloadForReference = (download: ScopedFileDownload | undefined, reference: string | undefined): FileProgress | undefined =>
  download && download.reference === reference ? download.transfer : undefined;

const safeFailureCopy = (failure: string): string => {
  const reason = failure.toLocaleLowerCase();
  if (/25 mib/.test(reason)) return 'Files must be 25 MiB or smaller.';
  if (/8 mib|file size/.test(reason)) return 'Files must be 8 MiB or smaller.';
  if (/rate limit|too many requests/.test(reason)) return 'The file service is busy. Wait a moment, then retry this transfer.';
  if (/expired/.test(reason)) return 'This file has expired. Ask your contact to send it again.';
  if (/verification|identity|contact/.test(reason)) return 'Check this contact again before sending files.';
  if (/quota/.test(reason)) return 'File storage quota reached. Try again after older files expire.';
  if (/storage|full/.test(reason)) return 'There is not enough storage. Free some space, then try again.';
  if (/cache|process/.test(reason)) return 'Select the original file again to restart this transfer.';
  if (/network|unavailable|timeout|connect|request-failed/.test(reason)) return 'Could not connect. Check your connection and retry in this session.';
  return 'Couldn’t send this file. Retry in this session or select the file again.';
};

const quotaCopy = (retryAt: number | undefined): string => retryAt === undefined ? 'File storage quota reached. Try again after older files expire.'
  : `File space is full right now. Try again after ${new Date(retryAt).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}.`;

/** includeName: false when the file name is already shown next to the status (UX A9 card). */
export const fileTransferCopy = (transfer: FileProgress, options: { includeName?: boolean } = {}): FileTransferCopy => {
  const percent = transfer.total > 0 ? Math.min(100, Math.max(0, Math.round((transfer.bytes / transfer.total) * 100))) : undefined;
  const progress = ['Uploading', 'Downloading', 'Verifying'].includes(transfer.phase) ? percent : undefined;
  const name = transfer.filename && options.includeName !== false ? `${transfer.filename} · ` : '';
  switch (transfer.phase) {
    case 'Idle': return { label: '', active: false };
    case 'Preparing': return { label: `${name}Preparing…`, active: true };
    case 'Encrypting': return { label: `${name}Protecting file…`, active: true };
    case 'Uploading': return { label: `${name}Sending…${progress === undefined ? '' : ` ${progress}%`}`, progress, active: true };
    case 'WaitingForRecipient': return { label: `${name}Sent`, active: false };
    case 'Downloading': return { label: `${name}Downloading…${progress === undefined ? '' : ` ${progress}%`}`, progress, active: true };
    case 'Verifying': return { label: `${name}Checking received file…${progress === undefined ? '' : ` ${progress}%`}`, progress, active: true };
    case 'Complete': return { label: `${name}Ready to save`, active: false };
    case 'Canceled': return { label: `${name}Transfer canceled`, active: false };
    case 'Expired': return { label: safeFailureCopy('expired'), active: false };
    case 'RestartRequired': return { label: 'Select the original file again to restart this transfer.', active: false };
    case 'Failed': {
      const label = transfer.diagnosticCode === 'FILE_RATE_LIMITED' ? 'The file service is busy. Wait a moment, then retry this transfer.'
        : transfer.diagnosticCode === 'FILE_QUOTA_EXCEEDED' ? quotaCopy(transfer.retryAt)
        : transfer.diagnosticCode === 'FILE_LIMITS_REFUSED' ? transfer.total > FILE_LIMITS.MAX_FILE_SIZE ? 'Files over 8 MiB can’t be sent right now. Choose a smaller file.' : 'The file service did not accept this file. Try again later.'
        : transfer.diagnosticCode === 'FILE_SERVICE_UNAVAILABLE' ? 'The file service is temporarily unavailable. Try again later.'
        : transfer.diagnosticCode === 'FILE_AUTHORIZATION_FAILED' ? 'This file request is not authorized. Reopen the conversation before retrying.'
        : safeFailureCopy(transfer.failure ?? '');
      return { label, active: false };
    }
  }
};

/** UX A9: file card badge. */
const MIME_LABELS: Record<string, string> = { 'application/pdf': 'PDF', 'text/plain': 'TXT', 'image/png': 'PNG', 'image/jpeg': 'JPEG', 'image/gif': 'GIF', 'image/webp': 'WEBP', 'application/zip': 'ZIP', 'audio/mpeg': 'MP3', 'video/mp4': 'MP4' };
/** Short type label for the card badge: the file extension (1–4 letters or digits), else a known MIME type, else FILE. */
export const fileTypeLabel = (name: string | undefined, mimeType?: string): string => {
  const extension = name?.match(/\.([A-Za-z0-9]{1,4})$/)?.[1];
  if (extension) return extension.toUpperCase();
  return (mimeType && MIME_LABELS[mimeType]) || 'FILE';
};
