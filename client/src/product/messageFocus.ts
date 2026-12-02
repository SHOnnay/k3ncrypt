/**
 * Search → chat hand-off: which message to bring into view once that chat shows it. Memory only, one entry,
 * forgotten after use, after 15 seconds, or on lock.
 */
const WINDOW_MS = 15_000;
let pending: { roomId: string; messageId: string; until: number } | undefined;

const listeners = new Set<() => void>();
/** The chat view listens, because it can stay mounted behind the list and would not re-render on its own. */
export const onMessageFocusRequest = (listener: () => void): (() => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const requestMessageFocus = (roomId: string, messageId: string, now = Date.now()): void => {
  pending = { roomId, messageId, until: now + WINDOW_MS };
  listeners.forEach((listener) => listener());
};
/** The message id waiting for this chat, if any. */
export const pendingMessageFocus = (roomId: string, now = Date.now()): string | undefined => {
  if (pending && now >= pending.until) pending = undefined;
  return pending && pending.roomId === roomId ? pending.messageId : undefined;
};
export const clearMessageFocus = (): void => { pending = undefined; };
