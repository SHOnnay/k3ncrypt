import React, { useEffect, useRef } from 'react';
import './ChatListScreen.css';

interface MuteDialogProps { name: string; muted: boolean; onCancel: () => void; onConfirm: () => void }

/**
 * Mute dialog. The web client keeps one mute setting per chat (sound off, badge still counts), so the dialog
 * offers that setting only; timed mutes (8 hours, 1 week) need a stored expiry the client does not have.
 * Tapping outside or pressing Escape closes it.
 */
export const MuteDialog: React.FC<MuteDialogProps> = ({ name, muted, onCancel, onConfirm }) => {
  const okRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    okRef.current?.focus();
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onCancel(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onCancel]);
  return <div className="u2-dialog-scrim" onClick={onCancel}>
    <div className="u2-dialog" role="dialog" aria-modal="true" aria-labelledby="u2-mute-title" onClick={(event) => event.stopPropagation()}>
      <h2 id="u2-mute-title">{muted ? `Unmute ${name}?` : `Mute ${name}?`}</h2>
      <p>{muted ? 'Sound turns back on for this chat.' : 'No sound for this chat until you unmute it. The unread badge still counts.'}</p>
      <div className="u2-dialog__actions">
        <button type="button" onClick={onCancel}>Cancel</button>
        <button type="button" ref={okRef} onClick={onConfirm}>OK</button>
      </div>
    </div>
  </div>;
};
