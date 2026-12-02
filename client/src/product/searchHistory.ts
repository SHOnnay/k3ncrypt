/**
 * Search reads one saved chat's decrypted history from this device's vault, only while unlocked.
 * Locked, archived or unknown chats give nothing. Nothing is fetched from the network.
 */
import { readMessages } from './messageStore';
import type { Message } from '../types';
import type { ConversationDescriptor, ProductSecureStorage } from './sessionStore';

export interface SearchHistorySource {
  storage: (ProductSecureStorage & { isLocked(): boolean }) | undefined;
  ready: boolean;
  saved: readonly Pick<ConversationDescriptor, 'roomId' | 'locallyArchived'>[];
}

export const readSearchHistory = async ({ storage, ready, saved }: SearchHistorySource, roomId: string): Promise<Message[]> => {
  if (!storage || !ready || storage.isLocked() || !saved.some((item) => item.roomId === roomId && !item.locallyArchived)) return [];
  return readMessages(storage, roomId).catch(() => []);
};
