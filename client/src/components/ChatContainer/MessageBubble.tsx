import { callRowSummary } from '../../product/callHistory';
/**
 * Message bubble component
 */

import React, { useId, useLayoutEffect, useRef, useState } from 'react';
import { FILE_PREFIX } from '@chat-e2ee/service';
import { useFiles } from '../../context/FileContext';
import { detachVerifiedOutput, previewableImageType } from '../../product/verifiedOutput';
import { PreviewCapacityError } from '../../product/previewResources';
import { Message } from '../../types/index';
import { formatMessageTime } from '../../utils/messageHandling';
import { useMedia } from '../../context/MediaContext';
import { useChat } from '../../context/ChatContext';
import { useOpenCheck } from '../../context/CheckContactContext';
import { checkCopy, checkName } from '../../content/checkCopy';
import { contactDisplayName } from '../../content/copy';
import { deriveMessageDeliveryVisibility } from '../../product/securityVisibility';
import { ApprovedIcon } from '../common/ApprovedIcon';
import { U2Icon } from '../common/U2Icon';
import { fileDownloadForReference, fileTransferCopy, fileTypeLabel } from '../../product/fileTransferCopy';
import './SecurityVisibility.css';
import './MessageBubble.css';

interface MessageBubbleProps {
  message: Message;
}

export const MessageBubble: React.FC<MessageBubbleProps> = ({ message }) => {
  const media = message.media;
  const { receive } = useMedia();
  const files = useFiles();
  const isFile = media?.reference?.startsWith(FILE_PREFIX);
  // Verified file output is moved into page memory as soon as it is ready, so the shared secure
  // disk slot is free for the next attachment and cancelling a browser save dialog loses nothing.
  const [saved, setSaved] = useState<{ filename: string; mimeType?: string }>();
  const { retryMessage, openingRoomId, protocolMode, channelHash, plaintextSession, contactIdentity, conversations = [], fileDetailsForReference, rememberFileDetails } = useChat();
  const openCheck = useOpenCheck();
  const activeContact = conversations.find((item) => item.roomId === channelHash);
  const contactName = checkName(contactDisplayName(activeContact?.label, activeContact?.roomId, activeContact?.remoteDisplayName, activeContact?.localNickname));
  const identityChanged = !!contactIdentity?.changeStatus && contactIdentity.changeStatus !== 'unchanged';
  const blockedNote = identityChanged ? checkCopy.fileBlockedChanged(contactName) : checkCopy.fileBlocked(contactName);
  const blockedAction = <button type="button" className="btn btn--secondary btn--tiny" onClick={openCheck}>{identityChanged ? checkCopy.checkAgain : checkCopy.checkNow}</button>;
  // Invariant: file transfer requires a verified, unchanged contact. The service enforces it;
  // the UI explains it instead of offering an action that will be refused (P0-1).
  const fileContactTrusted = contactIdentity?.verification === 'verified' && contactIdentity.changeStatus === 'unchanged';
  const instanceId = useId();
  const resourceKey = JSON.stringify([channelHash, message.id, media?.reference, instanceId]);
  const live = useRef({ mounted: false, generation: 0, key: resourceKey, scope: plaintextSession });
  live.current.key = resourceKey; live.current.scope = plaintextSession;
  const opening = useRef(false);
  const [mediaUrl, setMediaUrl] = useState<string>();
  const [mediaError, setMediaError] = useState('');
  const [isOpening, setIsOpening] = useState(false);
  const deliveryVisibility = deriveMessageDeliveryVisibility(message.delivery, protocolMode, message.relayAccepted);
  const downloadTransfer = fileDownloadForReference(files.download, media?.reference);
  const fileProgress = downloadTransfer ? fileTransferCopy(downloadTransfer) : undefined;
  const queued = Boolean(media?.reference && files.queued?.includes(media.reference));
  useLayoutEffect(() => {
    live.current.mounted = true;
    setMediaUrl(undefined); setSaved(undefined); setIsOpening(false); opening.current = false;
    return () => { live.current.mounted = false; live.current.generation++; files.previews.release(resourceKey); };
  }, [resourceKey, plaintextSession, files.previews]);
  const formatFileSize = (size: number): string => size < 1024 * 1024 ? `${Math.max(1, Math.round(size / 1024))} KB` : `${(size / (1024 * 1024)).toFixed(1)} MB`;
  const openMedia = async () => {
    if (!media?.reference || opening.current || !plaintextSession?.isCurrent()) return;
    const generation = ++live.current.generation;
    const current = () => live.current.mounted && plaintextSession.isCurrent() && live.current.generation === generation && live.current.key === resourceKey && live.current.scope === plaintextSession;
    opening.current = true; setIsOpening(true); setMediaError('');
    try {
      if (isFile) {
        const result = await files.receive(media.reference);
        if (!result) { if (current()) setMediaError('Couldn’t open this file. Check your connection or ask your contact to send it again.'); return; }
        if (!current()) { await result.dispose(); return; }
        const detached = await detachVerifiedOutput(result);
        if (!current()) return;
        const url = files.previews.add(resourceKey, detached.blob);
        setSaved({ filename: detached.filename, mimeType: detached.mimeType }); setMediaUrl(url);
        if (channelHash && detached.filename) void rememberFileDetails?.(channelHash, media.reference, { name: detached.filename, ...(detached.mimeType ? { mimeType: detached.mimeType } : {}) }).catch(() => undefined);
        return;
      }
      const result = await receive(media.reference);
      if (result) {
        try { if (current()) setMediaUrl(files.previews.add(resourceKey, new Blob([result.bytes], { type: result.mimeType }))); }
        finally { result.bytes.fill(0); }
      } else if (current()) setMediaError('Couldn’t open this file. Check your connection or ask your contact to send it again.');
    } catch (error) { if (current()) setMediaError(error instanceof PreviewCapacityError ? 'Close an open preview before downloading another file.' : 'Couldn’t open this file. Check your connection or ask your contact to send it again.'); }
    finally { if (current()) { opening.current = false; setIsOpening(false); } }
  };
  const closePreview = () => { live.current.generation++; files.previews.release(resourceKey); setSaved(undefined); setMediaUrl(undefined); };
  if (message.callEvent) {
    const row = callRowSummary(message.callEvent);
    return <div className={`message call-row call-row--${row.tone}`} aria-label="Local call history">
      <span className="call-row__icon" aria-hidden="true"><U2Icon name={message.callEvent.mode === 'video' ? 'video' : 'calls'} size={15} /></span>
      <span className="call-row__title">{row.title}</span>
      {row.duration && <span className="call-row__duration">{row.duration}</span>}
      <time className="call-row__time">{formatMessageTime(message.timestamp)}</time>
    </div>;
  }
  const fileCaption = isFile && message.text !== 'Protected file' && !message.text.startsWith(FILE_PREFIX) ? message.text : undefined;
  const fileDetails = isFile && media?.reference ? fileDetailsForReference?.(media.reference) : undefined;
  return (
    <div className={`message ${message.type}${isFile ? ' message--file' : ''}`}>
      {!isFile && <div className="message-text">{message.text}</div>}
      {isFile && <div className="message-file-card">
        <span className="message-file-icon" aria-hidden="true"><ApprovedIcon name="file" size={17} /><span className="message-file-badge">{fileTypeLabel(fileDetails?.name, fileDetails?.mimeType ?? media?.mimeType)}</span></span>
        <span className="message-file-details">
          <strong>{fileDetails?.name ?? fileCaption ?? 'Protected file'}</strong>
          <small>{media?.size !== undefined ? formatFileSize(media.size) : 'Encrypted attachment'} · Encrypted</small>
        </span>
        {media?.reference && !mediaUrl && !fileContactTrusted && <span className="message-file-blocked" role="note">{blockedNote} {blockedAction}</span>}
        {media?.reference && !mediaUrl && fileContactTrusted && (queued
          ? <span className="message-file-state" role="status" aria-label="Waiting for another file to finish">Waiting…</span>
          : <button className="message-file-action" type="button" onClick={openMedia} disabled={isOpening} aria-label={isOpening ? 'Downloading and checking protected file' : 'Download protected file'} title={isOpening ? 'Downloading and checking' : 'Download protected file'}><ApprovedIcon name="download" size={17} /></button>)}
        {mediaUrl && saved && <a className="message-file-action" href={mediaUrl} download={saved.filename || 'protected-file'} aria-label={`Save ${saved.filename}`} title="Save file"><ApprovedIcon name="download" size={17} /><span className="message-file-action__label">Save</span></a>}
        {mediaUrl && <button className="message-file-close" type="button" onClick={closePreview} aria-label="Close file preview" title="Close preview"><span aria-hidden="true">×</span></button>}
        {isFile && isOpening && fileProgress?.active && <div className="message-file-progress" role="status" aria-live="polite"><span>{fileProgress.label}</span>{fileProgress.progress !== undefined && <progress max={100} value={fileProgress.progress} aria-label="File download progress" />} <button type="button" onClick={files.cancel}>Cancel</button></div>}
        {isFile && mediaError && <div className="message-media-error" role="status">{mediaError}{isFile && media?.reference && fileContactTrusted && !isOpening && <> <button type="button" className="message-file-retry" onClick={openMedia}>Retry</button></>}</div>}
      </div>}
      {!isFile && media?.reference && !mediaUrl && !fileContactTrusted && <div className="message-media-blocked" role="note">{blockedNote} {blockedAction}</div>}
      {!isFile && media?.reference && !mediaUrl && fileContactTrusted && <button className="message-media-action" type="button" onClick={openMedia} disabled={isOpening}>{isOpening ? 'Opening and checking…' : `Open protected ${media.kind}`}</button>}
      {!isFile && mediaUrl && <button className="message-file-close" type="button" onClick={closePreview}>Close</button>}
      {!isFile && mediaUrl && media && media.kind !== 'image' && media.kind !== 'voice' && media.kind !== 'video' && <a className="message-media-action" href={mediaUrl} download="protected-file">Save protected file</a>}
      {!isFile && mediaError && <div className="message-media-error" role="status">{mediaError}</div>}
      {saved && mediaUrl && previewableImageType(saved.mimeType) && <img className="message-media-preview" src={mediaUrl} alt="Downloaded photo" />}
      {!isFile && mediaUrl && media?.kind === 'image' && <img className="message-media-preview" src={mediaUrl} alt="Protected image" />}
      {mediaUrl && media?.kind === 'voice' && <audio className="message-media-audio" controls src={mediaUrl} />}
      {mediaUrl && media?.kind === 'video' && <video className="message-media-preview" controls src={mediaUrl} />}
      <div className="message-meta">
        <span>{formatMessageTime(message.timestamp)}</span>
        {message.type === 'sent' && message.delivery === 'accepted' && message.relayAccepted && <U2Icon name="check" size={12} className="message-tick" />}
        {message.type === 'sent' && message.delivery === 'failed' && !openingRoomId && <button type="button" title={deliveryVisibility.explanation} onClick={() => retryMessage(message.id)}>Could not confirm · Retry</button>}
        {message.type === 'sent' && message.delivery === 'held' && !message.text.startsWith('k3ncrypt-file-') && !openingRoomId && <button type="button" title={deliveryVisibility.explanation} onClick={() => retryMessage(message.id)}>Not sent · Retry securely</button>}
        {message.type === 'sent' && message.delivery === 'held' && message.text.startsWith('k3ncrypt-file-') && <span title={deliveryVisibility.explanation}>Not sent · Select the file again</span>}
        {message.type === 'sent' && message.delivery !== 'failed' && message.delivery && (
          <details className="message-delivery-details">
            <summary aria-label={`Message status: ${deliveryVisibility.summaryLabel}`}>{deliveryVisibility.summaryLabel}</summary>
            <p>{deliveryVisibility.explanation}</p>
          </details>
        )}
      </div>
    </div>
  );
};
