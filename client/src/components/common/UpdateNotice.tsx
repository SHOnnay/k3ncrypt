import React, { useEffect, useSyncExternalStore } from 'react';
import { onRelayConnected } from '@chat-e2ee/service';
import { useChat } from '../../context/ChatContext';
import { ownBuildId, fetchRelayBuildId } from '../../config/buildInfo';
import { callKeepsAppInUse } from '../../product/idleLock';
import { pendingUserWork } from '../../product/connectionStatus';
import { StaleTabWatch, reloadNoticeHeld, subscribeReloadHolds } from '../../product/staleTab';

const sessionMemory = (): Storage | undefined => { try { return window.sessionStorage; } catch { return undefined; } };
/** One per page load, so its memory of "already asked before this reload" is read once. */
let shared: StaleTabWatch | undefined;
const staleTab = (): StaleTabWatch => shared ??= new StaleTabWatch({ ownId: ownBuildId(), fetchId: fetchRelayBuildId, storage: sessionMemory() });

/** K3-109: asks for a reload when the relay runs another build. Checked at start, when a chat (re)connects and when the tab is shown. */
export const UpdateNotice: React.FC = () => {
  const { messages, displayedMessages, callActive, callLifecycleState } = useChat();
  const watch = staleTab();
  const stale = useSyncExternalStore(watch.subscribe, watch.stale, () => false);
  const held = useSyncExternalStore(subscribeReloadHolds, reloadNoticeHeld, () => false);
  useEffect(() => {
    const visible = () => { if (document.visibilityState === 'visible') watch.check(); };
    document.addEventListener('visibilitychange', visible);
    const stop = onRelayConnected(watch.check);
    watch.check();
    return () => { document.removeEventListener('visibilitychange', visible); stop(); };
  }, [watch]);
  const inCall = callActive || callKeepsAppInUse(true, callLifecycleState);
  const show = stale && !held && !inCall && !pendingUserWork({ messages: displayedMessages ?? messages });
  useEffect(() => { if (show) watch.shown(); }, [show, watch]);
  if (!show) return null;
  return <div className="update-notice" role="status" data-testid="update-notice">
    <p>K3NCRYPT was updated. Reload this page to use the current version.</p>
    <button type="button" onClick={() => { if (!reloadNoticeHeld()) window.location.reload(); }}>Reload</button>
    <button type="button" onClick={() => watch.dismiss()}>Not now</button>
  </div>;
};
