/** N1: when an incoming message should make a sound, raise a notification or count as unread. Pure; no DOM access. */

export interface ReceiveContext {
  readonly roomId: string;
  /** The chat currently open on screen, if any. */
  readonly openRoomId?: string;
  /** False when the tab or app is in the background. */
  readonly pageVisible: boolean;
  readonly muted: boolean;
  readonly soundsEnabled: boolean;
  readonly notificationsEnabled: boolean;
}

/** A saved mute end time: `null` is Always, a number is the moment the mute ends. Missing means not muted. */
export type MuteUntil = number | null;
export const MUTE_EIGHT_HOURS_MS = 8 * 60 * 60 * 1000;
export const MUTE_ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** Muted while the end time is still ahead; from the end time on, the chat alerts again. */
export const isMuteActive = (until: MuteUntil | undefined, now: number): boolean => until === null || (typeof until === 'number' && now < until);

export interface ReceivePlan { readonly unread: boolean; readonly sound: boolean; readonly notify: boolean; }

/**
 * Unread: the person has not had this chat in front of them. Sound: same condition, unless muted.
 * Notification: only while the page is hidden, unless muted. Mute never hides the unread badge.
 */
export const planIncomingMessage = (context: ReceiveContext): ReceivePlan => {
  const inView = context.pageVisible && context.openRoomId === context.roomId;
  return {
    unread: !inView,
    sound: !inView && !context.muted && context.soundsEnabled,
    notify: !context.pageVisible && !context.muted && context.notificationsEnabled,
  };
};

export type UnreadCounts = Readonly<Record<string, number>>;
const MAX_COUNT = 999;

export const addUnread = (counts: UnreadCounts, roomId: string): UnreadCounts => ({ ...counts, [roomId]: Math.min(MAX_COUNT, (counts[roomId] ?? 0) + 1) });
export const clearUnread = (counts: UnreadCounts, roomId: string): UnreadCounts => {
  if (!counts[roomId]) return counts;
  const { [roomId]: _removed, ...rest } = counts;
  return rest;
};
export const totalUnread = (counts: UnreadCounts): number => Object.values(counts).reduce((sum, value) => sum + value, 0);
export const badgeLabel = (count: number): string => count > 99 ? '99+' : String(count);
export const tabTitle = (baseTitle: string, total: number): string => total > 0 ? `(${badgeLabel(total)}) ${baseTitle}` : baseTitle;

/** Ask once, after the first chat exists, and only while the browser still has no answer. */
export const shouldOfferNotificationPermission = (state: { permission: NotificationPermission | 'unsupported'; hasChat: boolean; alreadyOffered: boolean }): boolean =>
  state.permission === 'default' && state.hasChat && !state.alreadyOffered;

export interface CallAlertContext {
  readonly pageVisible: boolean;
  /** document.hasFocus(): false when another window is in front of a visible tab. */
  readonly pageFocused: boolean;
  readonly muted: boolean;
  readonly notificationsEnabled: boolean;
  readonly permission: NotificationPermission | 'unsupported';
}

/** A call alert is only for someone not looking at the app: hidden tab or unfocused window, chat not muted, permission granted. */
export const shouldAlertCall = (context: CallAlertContext): boolean =>
  (!context.pageVisible || !context.pageFocused) && !context.muted && context.notificationsEnabled && context.permission === 'granted';

export interface CallAlertUpdate {
  readonly callId: string;
  readonly state: string;
  /** Set when local call history recorded this call's end. */
  readonly outcome?: 'completed' | 'missed' | 'declined' | 'canceled' | 'failed';
  readonly direction?: 'incoming' | 'outgoing';
}

/** Which alert a call update deserves: one per ringing call, and one when an incoming call ends unanswered. */
export const callAlertKind = (update: CallAlertUpdate, alreadyRung: ReadonlySet<string>): 'incoming-call' | 'missed-call' | undefined => {
  if (update.state === 'ringing') return alreadyRung.has(update.callId) ? undefined : 'incoming-call';
  return update.outcome === 'missed' && update.direction === 'incoming' ? 'missed-call' : undefined;
};

/**
 * One step per call update. `rung` holds calls that are ringing now. The ringing alert is closed once, on that
 * call's move out of ringing, so a duplicate ending or the next call never removes a missed-call alert.
 */
export const callAlertStep = (update: CallAlertUpdate, rung: Set<string>): { alert: 'incoming-call' | 'missed-call' | undefined; closeRinging: boolean } => {
  const alert = callAlertKind(update, rung);
  if (update.state === 'ringing') { rung.add(update.callId); return { alert, closeRinging: false }; }
  const closeRinging = rung.delete(update.callId);
  return { alert, closeRinging };
};
