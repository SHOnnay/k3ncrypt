import { DEFAULT_IDLE_LOCK_MINUTES, normalizeIdleLockMinutes, type IdleLockMinutes } from './idleLock';

/** generic: fixed words only. sender: a checked contact's name. preview: a checked contact's name and short text. */
export type NotificationMode = 'generic' | 'sender' | 'preview';
const notificationModes: readonly NotificationMode[] = ['generic', 'sender', 'preview'];
const isNotificationMode = (value: unknown): value is NotificationMode => notificationModes.includes(value as NotificationMode);

export interface PrivacyPreferences {
  notificationsEnabled: boolean;
  /** What a system alert may say. Names and text only ever appear for checked contacts. */
  notificationMode: NotificationMode;
  mutedConversations: readonly string[];
  blurSensitiveContent: boolean;
  screenPrivacy: boolean;
  ringtoneEnabled: boolean;
  analytics: false;
  mediaAutoDownload: boolean;
  /** On by default since 2026-11-29; stored as an explicit opt-out. See calls/connectionHelper.ts. */
  connectionHelper: boolean;
  /** Media only through TURN, so the contact never learns this device's IP address. Off by default. */
  alwaysRelayCalls: boolean;
  /** Lock the vault after this many minutes without input while the app is open. 0 is Off. */
  idleLockMinutes: IdleLockMinutes;
}

export const PRIVACY_PREFERENCES_KEY = 'k3ncrypt:privacy:v1';
const KEY = PRIVACY_PREFERENCES_KEY;
export const defaultPrivacyPreferences: PrivacyPreferences = Object.freeze({ notificationsEnabled: true, notificationMode: 'generic', mutedConversations: [], blurSensitiveContent: false, screenPrivacy: false, ringtoneEnabled: true, analytics: false, mediaAutoDownload: false, connectionHelper: true, alwaysRelayCalls: false, idleLockMinutes: DEFAULT_IDLE_LOCK_MINUTES });

export const readPrivacyPreferences = (): PrivacyPreferences => {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? 'null') as (Partial<PrivacyPreferences> & { notificationPreviews?: unknown }) | null;
    return {
      notificationsEnabled: value?.notificationsEnabled !== false,
      // Saved before the mode existed: previews on becomes 'preview', anything else 'generic'. Never upgrade to names.
      notificationMode: isNotificationMode(value?.notificationMode) ? value!.notificationMode : value?.notificationPreviews === true && value?.notificationMode === undefined ? 'preview' : 'generic',
      mutedConversations: Array.isArray(value?.mutedConversations) ? value!.mutedConversations.filter((id): id is string => typeof id === 'string').slice(0, 100) : [],
      blurSensitiveContent: value?.blurSensitiveContent === true,
      screenPrivacy: value?.screenPrivacy === true,
      ringtoneEnabled: value?.ringtoneEnabled !== false,
      analytics: false,
      mediaAutoDownload: value?.mediaAutoDownload === true,
      connectionHelper: (value as { connectionHelperOff?: unknown } | null)?.connectionHelperOff !== true,
      alwaysRelayCalls: value?.alwaysRelayCalls === true,
      idleLockMinutes: normalizeIdleLockMinutes(value?.idleLockMinutes),
    };
  } catch { return { ...defaultPrivacyPreferences }; }
};

export const writePrivacyPreferences = (value: PrivacyPreferences): PrivacyPreferences => {
  const enforced: PrivacyPreferences = { notificationsEnabled: value.notificationsEnabled !== false, notificationMode: isNotificationMode(value.notificationMode) ? value.notificationMode : 'generic', mutedConversations: Array.from(new Set(value.mutedConversations.filter((id) => typeof id === 'string'))).slice(0, 100), blurSensitiveContent: value.blurSensitiveContent === true, screenPrivacy: value.screenPrivacy === true, ringtoneEnabled: value.ringtoneEnabled !== false, analytics: false, mediaAutoDownload: value.mediaAutoDownload === true, connectionHelper: value.connectionHelper !== false, alwaysRelayCalls: value.alwaysRelayCalls === true, idleLockMinutes: normalizeIdleLockMinutes(value.idleLockMinutes) };
  // The helper is stored as an opt-out so everyone who never chose gets the new default.
  const { connectionHelper, ...rest } = enforced;
  localStorage.setItem(KEY, JSON.stringify({ ...rest, connectionHelperOff: !connectionHelper }));
  return enforced;
};

/** Changes only the given fields on top of what is saved now, so a tab with old values never writes them back. */
export const updateStoredPrivacyPreferences = (next: Partial<PrivacyPreferences>): PrivacyPreferences =>
  writePrivacyPreferences({ ...readPrivacyPreferences(), ...next, analytics: false });
