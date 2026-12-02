import React from 'react';
import { U2Icon } from '../common/U2Icon';
import type { ChatListEntry } from '../../product/chatListSnapshot';

/** Your own last message: one tick once the relay has it (no recipient receipt exists), or a plain "Not sent". */
export const RowDelivery: React.FC<{ entry?: ChatListEntry }> = ({ entry }) => {
  if (!entry?.outgoing || entry.kind === 'call') return null;
  if (entry.delivery === 'sent') return <span className="u2-row__tick u2-row__tick--sent"><U2Icon name="check" size={14} /><span className="u2-sr">Sent</span></span>;
  if (entry.delivery === 'failed' || entry.delivery === 'held') return <span className="u2-row__failed">Not sent · </span>;
  if (entry.delivery === 'pending') return <span className="u2-sr">Sending. </span>;
  return null;
};
