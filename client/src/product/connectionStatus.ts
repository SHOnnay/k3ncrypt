import { connectionCopy } from '../content/checkCopy';

/**
 * Web gap 5 (Android ConnectionNotice.kt): reconnecting is silent. A notice appears only after
 * CONNECTION_NOTICE_DELAY_MS without a connection AND when something the person did is waiting for it (a message to
 * send, a file moving, a typed draft). With no network at all (the browser says offline) a calm offline notice
 * appears after the same delay. Presentation only: it never decides whether anything is sent.
 */
export const CONNECTION_NOTICE_DELAY_MS = 5_000;

export type ConnectionNotice = 'none' | 'connecting' | 'offline';

export const connectionNotice = (connected: boolean, disconnectedForMs: number, online: boolean, pendingWork: boolean): ConnectionNotice => {
  if (connected) return 'none';
  if (disconnectedForMs < CONNECTION_NOTICE_DELAY_MS) return 'none';
  if (!online) return 'offline';
  return pendingWork ? 'connecting' : 'none';
};

export const connectionNoticeCopy = (notice: Exclude<ConnectionNotice, 'none'>): { label: string; help: string } =>
  notice === 'offline' ? { label: connectionCopy.offline, help: connectionCopy.offlineHelp }
    : { label: connectionCopy.connecting, help: connectionCopy.connectingHelp };

/** User-visible work that waits for the connection. Settled history (received, delivered, failed) is not. */
export const pendingUserWork = (input: {
  readonly messages?: ReadonlyArray<{ readonly type: string; readonly delivery?: string; readonly relayAccepted?: boolean }>;
  readonly transferActive?: boolean;
  readonly draftTyped?: boolean;
}): boolean => Boolean(input.transferActive || input.draftTyped ||
  input.messages?.some((message) => message.type === 'sent' && message.delivery === 'pending' && !message.relayAccepted));
