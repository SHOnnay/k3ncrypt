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

/**
 * Removes control characters, line separators and invisible format characters (bidi overrides, zero-width
 * space and joiners, word joiner, BOM), then cuts by character. The zero-width joiner stays so emoji
 * sequences such as a family keep together; variation selectors are not format characters and stay too.
 */
const safe = (value: string, size: number): string => Array.from(value.replace(/(?!\u200D)[\p{Cc}\p{Cf}\u2028\u2029]/gu, '').trim()).slice(0, size).join('');

/** Same rule as Android localNotificationText: names and text only for checked contacts, and only as far as the mode allows. */
const notificationBody = (event: ProductNotification, mode: NotificationMode): string => {
  const generic = genericBody[event.kind];
  if (event.kind === 'security' || mode === 'generic' || event.senderChecked !== true) return generic;
  const name = safe(event.sender ?? '', 40);
  if (!name) return generic;
  const text = (event.kind === 'message' || event.kind === 'group-message') && mode === 'preview' ? event.preview : undefined;
  const cleaned = text ? safe(text, 120) : '';
  if (!cleaned) return `${generic} from ${name}`;
  // File and media references carry key material; they are never shown as text. Checked after cleaning.
  return `${name}: ${cleaned.startsWith('k3ncrypt-') ? 'Protected file' : cleaned}`;
};

/** The local name for a contact, or nothing. Never the room-derived fallback label, so no part of a room id reaches an alert. */
export const notificationSenderName = (descriptor: { label?: string; remoteDisplayName?: string; localNickname?: string } | undefined): string | undefined => {
  if (!descriptor) return undefined;
  const name = contactDisplayName(descriptor.label, undefined, descriptor.remoteDisplayName, descriptor.localNickname);
  return name === contactDisplayName(undefined, undefined) ? undefined : name;
};

// Tags are visible to the operating system, so they carry a random alias per room that lasts for this page only.
const roomAliases = new Map<string, string>();
const roomAlias = (roomId: string): string => {
  let alias = roomAliases.get(roomId);
  if (!alias) {
    const bytes = new Uint8Array(8); globalThis.crypto.getRandomValues(bytes);
    alias = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    roomAliases.set(roomId, alias);
  }
  return alias;
};

/** Incoming and missed alerts for one chat share a tag, so a missed call replaces its ringing alert. */
export const notificationTag = (kind: ProductNotification['kind'], conversationId: string | undefined): string =>
  `k3ncrypt:${kind === 'incoming-call' || kind === 'missed-call' ? 'call' : kind}:${conversationId ? roomAlias(conversationId) : 'account'}`;

/** Produces metadata-minimizing notification text after a client event is authenticated. The title never names anyone. */
export const notificationPayload = (event: ProductNotification, preferences: PrivacyPreferences): NotificationPayload | undefined => {
  if (!preferences.notificationsEnabled || (event.conversationId && preferences.mutedConversations.includes(event.conversationId))) return undefined;
  return { title: 'K3NCRYPT', body: notificationBody(event, preferences.notificationMode), tag: notificationTag(event.kind, event.conversationId), silent: event.kind === 'incoming-call' };
};

// Alerts shown by this page, so they can be closed when a call stops ringing or the app locks.
const openNotifications = new Set<{ tag: string; close(): void }>();

export const openNotificationCount = (): number => openNotifications.size;

/** Closes this page's alerts with that tag, or all of them. */
export const closeNotifications = (tag?: string): void => {
  for (const notification of Array.from(openNotifications)) {
    if (tag !== undefined && notification.tag !== tag) continue;
    openNotifications.delete(notification);
    try { notification.close(); } catch { /* already gone */ }
  }
};

export const browserNotificationBoundary = (): NotificationBoundary | undefined => {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return undefined;
  return { show: (payload, onClick) => {
    const notification = new Notification(payload.title, { body: payload.body, tag: payload.tag, silent: payload.silent });
    const entry = { tag: payload.tag, close: () => notification.close() };
    // The browser replaced any older alert with this tag; forget those so the list stays small.
    for (const older of Array.from(openNotifications)) if (older.tag === payload.tag) openNotifications.delete(older);
    openNotifications.add(entry);
    notification.onclose = () => { openNotifications.delete(entry); };
    if (onClick) notification.onclick = () => { openNotifications.delete(entry); notification.close(); onClick(); };
  } };
};

export const deliverNotification = (event: ProductNotification, preferences: PrivacyPreferences, boundary = browserNotificationBoundary(), onClick?: () => void): boolean => {
  const payload = notificationPayload(event, preferences);
  if (!payload || !boundary) return false;
  boundary.show(payload, onClick);
  return true;
};
