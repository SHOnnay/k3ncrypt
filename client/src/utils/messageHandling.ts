/**
 * Message handling utilities
 */

import { Message } from '../types/index';

export function createMessage(
  sender: string,
  text: string,
  type: 'sent' | 'received'
): Message {
  return {
    id: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    sender,
    text,
    type,
    timestamp: new Date(),
  };
}

export function formatMessageTime(date: Date): string {
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}
