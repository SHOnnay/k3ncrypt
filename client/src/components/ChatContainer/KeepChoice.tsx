import React from 'react';
import { FILE_RETENTION_DAYS, type FileRetentionDays } from '../../../../service/src/files/protocol';

/** K3-209 D: how long the relay keeps this file if the contact does not save it first. */
export const KeepChoice: React.FC<{ days: FileRetentionDays; onChange: (days: FileRetentionDays) => void; disabled: boolean }> = ({ days, onChange, disabled }) => (
  <label className="attachment-draft-keep">
    <span>Keep</span>
    <select value={days} disabled={disabled} title="How long your contact can download this file" onChange={(event) => onChange(Number(event.target.value) as FileRetentionDays)}>
      {FILE_RETENTION_DAYS.map((choice) => <option key={choice} value={choice}>{choice === 1 ? '1 day' : `${choice} days`}</option>)}
    </select>
  </label>
);
