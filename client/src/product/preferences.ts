export interface PrivacyPreferences {
  notificationsEnabled: boolean;
  notificationPreviews: boolean;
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
}

const KEY = 'k3ncrypt:privacy:v1';
export const defaultPrivacyPreferences: PrivacyPreferences = Object.freeze({ notificationsEnabled: true, notificationPreviews: false, mutedConversations: [], blurSensitiveContent: false, screenPrivacy: false, ringtoneEnabled: true, analytics: false, mediaAutoDownload: false, connectionHelper: true, alwaysRelayCalls: false });

export const readPrivacyPreferences = (): PrivacyPreferences => {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<PrivacyPreferences> | null;
    return {
      notificationsEnabled: value?.notificationsEnabled !== false,
      notificationPreviews: value?.notificationPreviews === true,
      mutedConversations: Array.isArray(value?.mutedConversations) ? value!.mutedConversations.filter((id): id is string => typeof id === 'string').slice(0, 100) : [],
      blurSensitiveContent: value?.blurSensitiveContent === true,
      screenPrivacy: value?.screenPrivacy === true,
      ringtoneEnabled: value?.ringtoneEnabled !== false,
      analytics: false,
      mediaAutoDownload: value?.mediaAutoDownload === true,
      connectionHelper: (value as { connectionHelperOff?: unknown } | null)?.connectionHelperOff !== true,
      alwaysRelayCalls: value?.alwaysRelayCalls === true,
    };
  } catch { return { ...defaultPrivacyPreferences }; }
};

export const writePrivacyPreferences = (value: PrivacyPreferences): PrivacyPreferences => {
  const enforced: PrivacyPreferences = { notificationsEnabled: value.notificationsEnabled !== false, notificationPreviews: value.notificationPreviews === true, mutedConversations: Array.from(new Set(value.mutedConversations.filter((id) => typeof id === 'string'))).slice(0, 100), blurSensitiveContent: value.blurSensitiveContent === true, screenPrivacy: value.screenPrivacy === true, ringtoneEnabled: value.ringtoneEnabled !== false, analytics: false, mediaAutoDownload: value.mediaAutoDownload === true, connectionHelper: value.connectionHelper !== false, alwaysRelayCalls: value.alwaysRelayCalls === true };
  // The helper is stored as an opt-out so everyone who never chose gets the new default.
  const { connectionHelper, ...rest } = enforced;
  localStorage.setItem(KEY, JSON.stringify({ ...rest, connectionHelperOff: !connectionHelper }));
  return enforced;
};
