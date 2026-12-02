import { callRowSummary } from './callHistory';
import { conversationRowOpenStatus } from './conversationOpenCopy';
import { conversationStateCopy, type ConversationDiagnostic } from './conversationEligibility';
import type { ConversationDescriptor } from './sessionStore';
import type { Message } from '../types/index';

/** Everything a chat list row needs that depends on the open conversation. Presentation only. */
export interface RowPreviewContext {
  channelHash: string;
  latest?: Message;
  protocolMode: 'legacy' | 'modern';
  sessionHealth: 'healthy' | 'unhealthy' | 'renewal-pending';
  pendingConversation?: { roomId: string };
  conversationOpenError?: { roomId: string };
  unavailable: readonly ConversationDiagnostic[];
}

/** The one-line status under a chat name. Only the open conversation has a last event on this device list. */
export const conversationRowPreview = (conversation: ConversationDescriptor, ctx: RowPreviewContext): string => {
  const diagnostic = ctx.unavailable.find((item) => item.roomId === conversation.roomId);
  const openStatus = conversationRowOpenStatus(conversation.roomId, { pending: ctx.pendingConversation, error: ctx.conversationOpenError });
  if (openStatus) return openStatus;
  if (diagnostic) return conversationStateCopy(diagnostic);
  if (conversation.bootstrapState === 'PENDING_REMOTE' || conversation.bootstrapState === 'PENDING_LOCAL' || (conversation.relationship === 'invitation' && !conversation.remoteAddress)) return 'Waiting for contact to accept';
  if (conversation.bootstrapState === 'FAILED_OR_UNSUPPORTED') return 'Invitation needs a compatible link';
  const open = ctx.channelHash === conversation.roomId;
  if (open && ctx.protocolMode === 'modern' && ctx.sessionHealth === 'unhealthy') return 'Secure connection needs renewing';
  if (open && ctx.protocolMode === 'modern' && ctx.sessionHealth === 'renewal-pending') return 'Waiting for your contact to confirm';
  if (open && ctx.latest?.callEvent) return callRowSummary(ctx.latest.callEvent).title;
  if (open && ctx.latest?.text) return ctx.latest.text;
  if (open) return 'Conversation open';
  return 'Saved on this device';
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Light and Dark: "2m", "1h", weekday inside a week, then a short date. */
export const relativeRowTime = (date: Date | undefined, now: Date, locale?: string): string => {
  if (!date) return '';
  const age = now.getTime() - date.getTime();
  if (age < 0 || age < MINUTE) return 'now';
  if (age < HOUR) return `${Math.floor(age / MINUTE)}m`;
  if (age < DAY) return `${Math.floor(age / HOUR)}h`;
  if (age < 7 * DAY) return new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(date);
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(date);
};

/** Bugged: clock time today (24 hour), weekday after that. */
export const clockRowTime = (date: Date | undefined, now: Date, locale?: string): string => {
  if (!date) return '';
  const sameDay = date.toDateString() === now.toDateString();
  if (sameDay) return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
  return relativeRowTime(date, now, locale);
};
