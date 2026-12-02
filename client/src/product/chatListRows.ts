import { entryFromMessage, type ChatListEntry, type ChatListSnapshot } from './chatListSnapshot';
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
  /** Saved last events of every chat (encrypted vault, in memory while unlocked). */
  chatList?: ChatListSnapshot;
}

/** The last event a row shows: the saved one, or the open chat's newest message when that is newer. */
export const rowEntry = (roomId: string, ctx: Pick<RowPreviewContext, 'channelHash' | 'latest' | 'chatList'>): ChatListEntry | undefined => {
  const saved = ctx.chatList?.[roomId];
  const live = ctx.channelHash === roomId && ctx.latest ? entryFromMessage(ctx.latest) : undefined;
  return live && (!saved || live.at >= saved.at) ? live : saved;
};

/** The one-line status under a chat name: a state that needs attention, else the chat's last event. */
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
  const entry = rowEntry(conversation.roomId, ctx);
  if (entry?.preview) return entry.preview;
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
