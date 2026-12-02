import React, { useEffect, useRef } from 'react';
import './ChatListScreen.css';

interface MuteDialogProps { name: string; muted: boolean; onCancel: () => void; onConfirm: () => void; returnFocusTo?: HTMLElement | null }

/**
 * Mute dialog. The web client keeps one mute setting per chat (sound off, badge still counts), so the dialog
 * offers that setting only; timed mutes (8 hours, 1 week) need a stored expiry the client does not have.
 * Tapping outside or pressing Escape closes it.
 */
export const MuteDialog: React.FC<MuteDialogProps> = ({ name, muted, onCancel, onConfirm, returnFocusTo }) => {
  const okRef = useRef<HTMLButtonElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const cancel = useRef(onCancel); cancel.current = onCancel;
  useEffect(() => {
    okRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { cancel.current(); return; }
      if (event.key !== 'Tab') return;
      // Focus trap: Tab and Shift+Tab stay between the dialog's buttons.
      const buttons = Array.from(boxRef.current?.querySelectorAll<HTMLElement>('button') ?? []);
      if (buttons.length === 0) return;
      const first = buttons[0]; const last = buttons[buttons.length - 1];
      if (!boxRef.current?.contains(document.activeElement)) { event.preventDefault(); first.focus(); }
      else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('keydown', onKey); returnFocusTo?.focus?.(); };
  }, [returnFocusTo]);
  return <div className="u2-dialog-scrim" onClick={onCancel}>
    <div className="u2-dialog" ref={boxRef} role="dialog" aria-modal="true" aria-labelledby="u2-mute-title" onClick={(event) => event.stopPropagation()}>
      <h2 id="u2-mute-title">{muted ? `Unmute ${name}?` : `Mute ${name}?`}</h2>
      <p>{muted ? 'Sound turns back on for this chat.' : 'No sound for this chat until you unmute it. The unread badge still counts.'}</p>
      <div className="u2-dialog__actions">
        <button type="button" onClick={onCancel}>Cancel</button>
        <button type="button" ref={okRef} onClick={onConfirm}>OK</button>
      </div>
    </div>
  </div>;
};
