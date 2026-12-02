import React, { useEffect, useRef, useState } from 'react';
import { MUTE_CHOICES, type MuteChoice } from '../../product/mutedChats';
import './ChatListScreen.css';

interface MuteDialogProps {
  name: string;
  /** Set while the chat is muted: "Muted" or "Muted until …". */
  mutedStatus?: string;
  /** The length already chosen, when known (Always). A timed mute preselects nothing: its length is not stored. */
  current?: Exclude<MuteChoice, 'off'>;
  onCancel: () => void;
  onChoose: (choice: MuteChoice) => void;
  returnFocusTo?: HTMLElement | null;
}

/**
 * Mute dialog, like Android: 8 hours, 1 week or Always, and Unmute while muted. Mute silences message sounds and
 * notifications for the chat; calls still ring and the unread badge still counts. Tapping outside or pressing
 * Escape closes it. While muted, Cancel has focus, so Enter never changes the length by accident.
 */
export const MuteDialog: React.FC<MuteDialogProps> = ({ name, mutedStatus, current, onCancel, onChoose, returnFocusTo }) => {
  const [choice, setChoice] = useState<Exclude<MuteChoice, 'off'> | undefined>(mutedStatus ? current : current ?? '8h');
  const okRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const startMuted = useRef(!!mutedStatus);
  const boxRef = useRef<HTMLDivElement>(null);
  const cancel = useRef(onCancel); cancel.current = onCancel;
  useEffect(() => {
    (startMuted.current ? cancelRef : okRef).current?.focus();
    const onKey = (event: KeyboardEvent) => {
      // Captured first and kept here, so a panel underneath (Settings) neither closes nor moves focus.
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancel.current(); return; }
      if (event.key !== 'Tab') return;
      event.stopPropagation();
      // Focus trap: Tab and Shift+Tab stay inside the dialog (the chosen option, then the buttons).
      const radios = Array.from(boxRef.current?.querySelectorAll<HTMLInputElement>('input[type="radio"]') ?? []);
      const radio = radios.find((item) => item.checked) ?? radios[0];
      const stops = [...(radio ? [radio] : []), ...Array.from(boxRef.current?.querySelectorAll<HTMLElement>('button:not([disabled])') ?? [])];
      if (stops.length === 0) return;
      const first = stops[0]; const last = stops[stops.length - 1];
      if (!boxRef.current?.contains(document.activeElement)) { event.preventDefault(); first.focus(); }
      else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('keydown', onKey, true); returnFocusTo?.focus?.(); };
  }, [returnFocusTo]);
  return <div className="u2-dialog-scrim" onClick={onCancel}>
    <div className="u2-dialog" ref={boxRef} role="dialog" aria-modal="true" aria-labelledby="u2-mute-title" aria-describedby="u2-mute-help" onClick={(event) => event.stopPropagation()}>
      <h2 id="u2-mute-title">{`Mute ${name}?`}</h2>
      <p id="u2-mute-help">{mutedStatus ? `${mutedStatus}. Choose a new length, or unmute.` : 'Message sounds and notifications are silenced for this chat. Calls still ring, and the unread badge still counts.'}</p>
      <div className="u2-mute-choices" role="radiogroup" aria-label="Mute for">
        {MUTE_CHOICES.map((item) => <label key={item.choice} className="u2-mute-choice">
          <input type="radio" name="u2-mute-length" value={item.choice} checked={choice === item.choice} onChange={() => setChoice(item.choice)} />
          <span>{item.label}</span>
        </label>)}
      </div>
      <div className="u2-dialog__actions">
        {mutedStatus && <button type="button" className="u2-dialog__lead" onClick={() => onChoose('off')}>Unmute</button>}
        <button type="button" ref={cancelRef} onClick={onCancel}>Cancel</button>
        <button type="button" ref={okRef} disabled={!choice} onClick={() => { if (choice) onChoose(choice); }}>OK</button>
      </div>
    </div>
  </div>;
};
