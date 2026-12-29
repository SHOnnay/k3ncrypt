import type { ResendableMessage } from '@chat-e2ee/service';
import type { Message } from '../types';
import { readMessages } from './messageStore';
import type { ProductSecureStorage } from './sessionStore';

/**
 * K3-308 re-send set: this chat's outbound messages with the exact text that was sent. History shows a short label for a
 * file or media message and keeps the sent text as its reference. A message whose sent text is no longer known, or that
 * was held as not sent securely, is left out.
 */
export const resendableMessages = (messages: readonly Message[]): ResendableMessage[] => messages.flatMap((message) => {
  if (message.type !== 'sent' || message.callEvent || message.delivery === 'accepted' || message.delivery === 'held') return [];
  const text = message.media ? message.media.reference : message.text;
  return text ? [{ clientId: message.id, text, sentAt: message.timestamp.getTime() }] : [];
});

export const readResendableMessages = async (storage: ProductSecureStorage, roomId: string): Promise<ResendableMessage[]> =>
  resendableMessages(await readMessages(storage, roomId));
