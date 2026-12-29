import React, { useEffect, useRef, useState } from 'react';
import { RecoveryKeyNotSavedError, checkVaultPassphrase, confirmationMatches, downloadBackupFile, type BackupFile, type PendingRecoveryKey, type PreparedBackup, type WebBackup } from '../../product/backupExport';

/** Plain words from docs/design/BACKUP_V1.md, for a browser: what no backup can bring back. */
export const WEB_NEVER_RECOVERABLE = [
  'Messages and calls after your last backup.',
  'Everything, if you lose both the 24 words and the backup files. Nobody, not even K3NCRYPT, can open a backup without the words.',
  'Files people sent you (the file itself expires on the server after 1, 3 or 7 days, as the sender chose).',
  'Messages that were still waiting to send when you backed up.',
  'Your passphrase and this browser’s settings (set them again when you restore).',
];

type Step =
  | { kind: 'idle' }
  | { kind: 'passphrase'; then: 'words' | 'export' }
  | { kind: 'words'; pending: PendingRecoveryKey }
  | { kind: 'save'; prepared: PreparedBackup };

interface BackupPanelProps {
  backup?: WebBackup;
  /** Injected in tests; the browser default unlocks a separate, read-only vault handle and locks it again. */
  checkPassphrase?: (secret: string) => Promise<boolean>;
  save?: (file: BackupFile) => void;
}

const noAutofill = { autoComplete: 'off', autoCorrect: 'off', autoCapitalize: 'none', spellCheck: false } as const;
const safeMessage = (error: unknown): string => error instanceof Error && /^[A-Z][\w ,.'’]+$/.test(error.message) ? error.message : 'Try again.';

/** Settings › Backup: recovery key, "Back up now" (two downloads, then a saved-files check) and the never-recoverable list. No restore (K3-308). */
export const BackupPanel: React.FC<BackupPanelProps> = ({ backup, checkPassphrase = checkVaultPassphrase, save = downloadBackupFile }) => {
  const [hasKey, setHasKey] = useState<boolean>();
  const [last, setLast] = useState<number>();
  const [step, setStep] = useState<Step>({ kind: 'idle' });
  const [secret, setSecret] = useState('');
  const [typed, setTyped] = useState(['', '', '']);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const pendingRef = useRef<PendingRecoveryKey>();
  // The backup surface this page may still act for; cleared when it changes or the page closes.
  const liveBackup = useRef<WebBackup>();

  const discardPending = () => { pendingRef.current?.wipe(); pendingRef.current = undefined; };
  const refresh = async (from: WebBackup) => {
    const [key, at] = await Promise.all([from.hasKey(), from.lastBackupAt()]);
    if (liveBackup.current === from) { setHasKey(key); setLast(at); }
  };
  useEffect(() => {
    liveBackup.current = backup;
    if (backup) void refresh(backup).catch(() => undefined);
    else { discardPending(); setStep({ kind: 'idle' }); }
    return () => { liveBackup.current = undefined; };
  }, [backup]);
  // Leaving the page discards a key that was never confirmed.
  useEffect(() => () => discardPending(), []);

  if (!backup) return <div className="unavailable-card"><strong>Unlock required</strong><p>Unlock this device to make a backup.</p></div>;

  const cancel = () => { discardPending(); setSecret(''); setTyped(['', '', '']); setStep({ kind: 'idle' }); };

  const afterPassphrase = async (then: 'words' | 'export') => {
    setBusy(true); setMessage('');
    try {
      const ok = await checkPassphrase(secret);
      setSecret('');
      if (!ok) { setMessage('That passphrase is not right.'); return; }
      if (then === 'words') {
        discardPending();
        const pending = await backup.newKey();
        // The page may have closed (or the vault locked) while the key was being made.
        if (liveBackup.current !== backup) { pending.wipe(); return; }
        pendingRef.current = pending;
        setTyped(['', '', '']);
        setStep({ kind: 'words', pending });
        return;
      }
      const prepared = await backup.build();
      if (liveBackup.current !== backup) return;
      setStep({ kind: 'save', prepared });
    } catch (error) {
      setStep({ kind: 'idle' });
      setMessage(`Backup failed: ${safeMessage(error)}`);
    } finally { setBusy(false); }
  };

  const confirmWords = async (pending: PendingRecoveryKey) => {
    if (!confirmationMatches(pending, typed)) { setMessage('Those words do not match. Look at your paper again.'); return; }
    setBusy(true);
    try {
      await backup.commit(pending, typed);
      setMessage('Recovery key saved. Now back up.');
    } catch (error) {
      // The pending key is wiped either way; never offer to save it again.
      setMessage(error instanceof RecoveryKeyNotSavedError ? error.message : 'The recovery key could not be saved. Start again for new words.');
    } finally {
      pendingRef.current = undefined;
      setTyped(['', '', '']); setStep({ kind: 'idle' }); setBusy(false);
      await refresh(backup).catch(() => undefined);
    }
  };

  const checkSaved = async (prepared: PreparedBackup, input: HTMLInputElement) => {
    const files = Array.from(input.files ?? []);
    // Cleared so that choosing the same files again is noticed.
    input.value = '';
    if (!files.length) return;
    setBusy(true); setMessage('');
    try {
      // Only files of an expected size are read; anything else cannot be one of the two backup files.
      const sizes = new Set(prepared.files.map((file) => file.bytes.byteLength));
      const picked = await Promise.all(files.filter((file) => sizes.has(file.size)).map(async (file) => new Uint8Array(await file.arrayBuffer())));
      if (await backup.confirmSaved(prepared, picked)) {
        setStep({ kind: 'idle' });
        setMessage('Both backup files are saved. Keep them somewhere safe, away from this browser.');
        await refresh(backup);
      } else setMessage('Those are not both files from this backup. Choose the two files you just saved.');
    } catch { setMessage('The files could not be checked. Try again.'); }
    finally { setBusy(false); }
  };

  return (
    <section className="settings-detail" aria-label="Backup">
      <div className="detail-intro"><h3>Backup</h3><p>A backup keeps your identity, your checked contacts and your messages in two files you save. Nothing is uploaded. Restoring a backup in the web app is not available yet.</p></div>

      {step.kind === 'passphrase' && (
        <div className="unavailable-card profile-name-card">
          <label htmlFor="backup-passphrase">Enter your passphrase to continue</label>
          <input id="backup-passphrase" name="k3-backup-recheck" className="message-input" type="password" value={secret} disabled={busy} {...noAutofill}
            onChange={(event) => setSecret(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && secret) void afterPassphrase(step.then); }} />
          <button className="btn btn--primary" type="button" disabled={busy || !secret} onClick={() => void afterPassphrase(step.then)}>Continue</button>
          <button className="btn btn--secondary" type="button" disabled={busy} onClick={cancel}>Cancel</button>
        </div>
      )}

      {step.kind === 'words' && (
        <div className="unavailable-card profile-name-card" data-testid="recovery-words-step">
          <strong>Write these 24 words on paper, in order. They are the only way to open your backup.</strong>
          <ol data-testid="recovery-words" style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '4px 24px', margin: '6px 0', paddingLeft: '32px', textAlign: 'left', fontFamily: 'ui-monospace, monospace', fontSize: '.9rem' }}>
            {step.pending.words.map((word, index) => <li key={index}>{word}</li>)}
          </ol>
          <p>To check you saved them, type words {step.pending.askAt.map((position) => position + 1).join(', ')}:</p>
          {step.pending.askAt.map((position, index) => (
            <React.Fragment key={position}>
              <label htmlFor={`backup-word-${index}`}>Word {position + 1}</label>
              <input id={`backup-word-${index}`} className="message-input" value={typed[index]} disabled={busy} {...noAutofill}
                onChange={(event) => setTyped(typed.map((value, at) => at === index ? event.target.value : value))} />
            </React.Fragment>
          ))}
          <button className="btn btn--primary" type="button" disabled={busy || typed.some((value) => !value.trim())} onClick={() => void confirmWords(step.pending)}>I wrote them down</button>
          <button className="btn btn--secondary" type="button" disabled={busy} onClick={cancel}>Cancel</button>
        </div>
      )}

      {step.kind === 'save' && (
        <div className="unavailable-card profile-name-card" data-testid="backup-save-step">
          <strong>Save both files, then choose them below to check they were saved.</strong>
          {step.prepared.files.map((file) => (
            <button key={file.name} className="btn btn--secondary" type="button" disabled={busy} onClick={() => save(file)}>Save {file.name}</button>
          ))}
          <label htmlFor="backup-check-files">Choose the two saved files</label>
          <input id="backup-check-files" type="file" multiple accept=".k3b" disabled={busy} onChange={(event) => void checkSaved(step.prepared, event.currentTarget)} />
          <button className="btn btn--secondary" type="button" disabled={busy} onClick={cancel}>Cancel</button>
        </div>
      )}

      {step.kind === 'idle' && (
        <div className="preference-list">
          <div className="state-card"><div>
            <strong>Recovery key</strong>
            <p>{hasKey ? 'A new key replaces the old one; older backups then need the old words.' : 'Make a recovery key of 24 words first. It is shown once.'}</p>
            <button className="btn btn--secondary" type="button" disabled={busy || hasKey === undefined} onClick={() => { setMessage(''); setStep({ kind: 'passphrase', then: 'words' }); }}>
              {hasKey ? 'Make a new recovery key' : 'Create recovery key'}
            </button>
          </div></div>
          <div className="state-card"><div>
            <strong>{last ? `Last backup: ${new Date(last).toLocaleString()}` : hasKey ? 'Not backed up with this key yet' : 'Not backed up yet'}</strong>
            <p>Makes an identity kit and an encrypted history file. Each backup has new, dated file names.</p>
            <button className="btn btn--primary" type="button" disabled={busy || !hasKey} onClick={() => { setMessage(''); setStep({ kind: 'passphrase', then: 'export' }); }}>Back up now</button>
          </div></div>
        </div>
      )}

      {message && <p className="detail-note" role="status">{message}</p>}
      <h4>Never recoverable</h4>
      <ul className="detail-note" style={{ paddingLeft: '20px' }}>{WEB_NEVER_RECOVERABLE.map((item) => <li key={item}>{item}</li>)}</ul>
    </section>
  );
};
