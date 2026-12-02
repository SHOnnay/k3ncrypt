/**
 * Join-by-invite view component.
 *
 * Accepts a full invitation fragment with independent message and control
 * secrets rather than a bare room id. The message secret never reaches the
 * relay; the control bearer authorizes membership.
 */

import React, { useEffect } from 'react';
import { Input } from '../common/Input';
import { Button } from '../common/Button';
import { useUrlHash } from '../../hooks/useUrlHash';
import { InvitationQrScanner } from './InvitationQr';
import './JoinHashView.css';

interface JoinHashViewProps {
  inviteInput: string;
  onInviteInputChange: (value: string) => void;
  onBack: () => void;
  onJoin: () => void;
  isLoading?: boolean;
  /** Opened from Contacts → Scan QR: start the camera at once. */
  startScan?: boolean;
  /** Opened from Contacts → Paste invite link: put the cursor in the field. */
  focusInput?: boolean;
  entryNonce?: number;
}

export const JoinHashView: React.FC<JoinHashViewProps> = ({
  inviteInput,
  onInviteInputChange,
  onBack,
  onJoin,
  isLoading = false,
  startScan = false,
  focusInput = false,
  entryNonce,
}) => {
  const { invite } = useUrlHash();

  // Auto-populate from the URL invite fragment if available
  useEffect(() => {
    if (invite && !inviteInput) {
      onInviteInputChange(`room=${invite.roomId}&secret=${invite.secret}&control=${invite.controlCapability}`);
    }
  }, [invite, inviteInput, onInviteInputChange]);

  useEffect(() => {
    if (focusInput) document.getElementById('channel-hash')?.focus();
  }, [focusInput, entryNonce]);

  return (
    <div className="join-hash-view">
      <Input
        id="channel-hash"
        label="Invitation"
        placeholder="Paste the invitation here"
        value={inviteInput}
        onChange={onInviteInputChange}
      />
      <p className="invite-note">An invitation doesn’t show who sent it. Check it’s really them before sharing files.</p>
      <InvitationQrScanner key={entryNonce} onScanned={onInviteInputChange} autoStart={startScan} />

      <div className="button-group">
        <Button id="back-btn" variant="secondary" onClick={onBack} disabled={isLoading}>
          Back
        </Button>
        <Button id="join-btn" variant="primary" onClick={onJoin} disabled={!inviteInput.trim() || isLoading}>
          {isLoading ? 'Opening conversation…' : 'Continue'}
        </Button>
      </div>
    </div>
  );
};
