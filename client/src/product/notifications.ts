import type { NotificationMode, PrivacyPreferences } from './preferences';
import { contactDisplayName } from '../content/copy';

export type { NotificationMode } from './preferences';

/**
 * `sender` is the local display name; `senderChecked` is true only for a contact checked on this
 * device whose security number has not changed since. Without it the alert stays generic.
 */
export type ProductNotification =
  | { kind: 'message' | 'group-message'; conversationId: string; sender?: string; senderChecked?: boolean; preview?: string }
  | { kind: 'incoming-call' | 'missed-call'; conversationId?: string; sender?: string; senderChecked?: boolean }
  | { kind: 'security'; conversationId?: string };

export type NotificationPayload = { title: 'K3NCRYPT'; body: string; tag: string; silent?: boolean };
export interface NotificationBoundary { show(payload: NotificationPayload, onClick?: () => void): void; }

const genericBody: Record<ProductNotification['kind'], string> = {
  message: 'New message', 'group-message': 'New group message', 'incoming-call': 'Incoming call', 'missed-call': 'Missed call', security: 'Security update',
};

const safe = (value: string, size: number): string => value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, size);

/** Same rule as Android localNotificationText: names and text only for checked contacts, and only as far as the mode allows. */
const notificationBody = (event: ProductNotification, mode: NotificationMode): string => {
  const generic = genericBody[event.kind];
  if (event.kind === 'security' || mode === 'generic' || event.senderChecked !== true) return generic;
  const name = safe(event.sender ?? '', 40);
  if (!name) return generic;
  const text = (event.kind === 'message' || event.kind === 'group-message') && mode === 'preview' ? event.preview : undefined;
  if (!text) return `${generic} from ${name}`;
  // File and media references carry key material; they are never shown as text.
  return `${name}: ${text.startsWith('k3ncrypt-') ? 'Protected file' : safe(text, 120)}`;
};

/** The local name for a contact, or nothing. Never the room-derived fallback label, so no part of a room id reaches an alert. */
export const notificationSenderName = (descriptor: { label?: string; remoteDisplayName?: string; localNickname?: string } | undefined): string | undefined => {
  if (!descriptor) return undefined;
  const name = contactDisplayName(descriptor.label, undefined, descriptor.remoteDisplayName, descriptor.localNickname);
  return name === contactDisplayName(undefined, undefined) ? undefined : name;
};

/** Incoming and missed alerts for one chat share a tag, so a missed call replaces its ringing alert. */
const notificationTag = (event: ProductNotification): string => {
  const kind = event.kind === 'incoming-call' || event.kind === 'missed-call' ? 'call' : event.kind;
  return `k3ncrypt:${kind}:${event.conversationId ?? 'account'}`;
};

/** Produces metadata-minimizing notification text after a client event is authenticated. The title never names anyone. */
export const notificationPayload = (event: ProductNotification, preferences: PrivacyPreferences): NotificationPayload | undefined => {
  if (!preferences.notificationsEnabled || (event.conversationId && preferences.mutedConversations.includes(event.conversationId))) return undefined;
  return { title: 'K3NCRYPT', body: notificationBody(event, preferences.notificationMode), tag: notificationTag(event), silent: event.kind === 'incoming-call' };
};

export const browserNotificationBoundary = (): NotificationBoundary | undefined => {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return undefined;
  return { show: (payload, onClick) => {
    const notification = new Notification(payload.title, { body: payload.body, tag: payload.tag, silent: payload.silent });
    if (onClick) notification.onclick = () => { notification.close(); onClick(); };
  } };
};

export const deliverNotification = (event: ProductNotification, preferences: PrivacyPreferences, boundary = browserNotificationBoundary(), onClick?: () => void): boolean => {
  const payload = notificationPayload(event, preferences);
  if (!payload || !boundary) return false;
  boundary.show(payload, onClick);
  return true;
};
