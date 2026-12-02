import { useEffect, useState } from 'react';
import { CONNECTION_NOTICE_DELAY_MS, connectionNotice, type ConnectionNotice } from '../product/connectionStatus';
import { useBrowserOnline } from './useBrowserOnline';

/** Web gap 5: the quiet notice for one place (chat header or a list), re-evaluated when the 5 s delay passes. */
export const useConnectionNotice = (connected: boolean, pendingWork: boolean): ConnectionNotice => {
  const online = useBrowserOnline();
  const [disconnectedSince, setDisconnectedSince] = useState<number | undefined>(() => connected ? undefined : Date.now());
  const [, setTick] = useState(0);
  useEffect(() => { setDisconnectedSince(connected ? undefined : Date.now()); }, [connected]);
  useEffect(() => {
    if (disconnectedSince === undefined) return undefined;
    const wait = CONNECTION_NOTICE_DELAY_MS - (Date.now() - disconnectedSince);
    if (wait <= 0) return undefined;
    const timer = window.setTimeout(() => setTick((value) => value + 1), wait);
    return () => window.clearTimeout(timer);
  }, [disconnectedSince]);
  const disconnectedForMs = connected || disconnectedSince === undefined ? 0 : Date.now() - disconnectedSince;
  return connectionNotice(connected, disconnectedForMs, online, pendingWork);
};
