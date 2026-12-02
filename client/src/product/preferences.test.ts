import { PRIVACY_PREFERENCES_KEY, readPrivacyPreferences, updateStoredPrivacyPreferences, writePrivacyPreferences } from './preferences';

describe('privacy preferences', () => {
  const values = new Map<string, string>();
  beforeAll(() => {
    Object.defineProperty(globalThis, 'localStorage', { value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      clear: () => values.clear(),
    } });
  });
  beforeEach(() => localStorage.clear());
  it('defaults analytics and previews off', () => expect(readPrivacyPreferences()).toEqual({ notificationsEnabled: true, notificationMode: 'generic', mutedConversations: [], blurSensitiveContent: false, screenPrivacy: false, ringtoneEnabled: true, analytics: false, mediaAutoDownload: false, connectionHelper: true, alwaysRelayCalls: false, idleLockMinutes: 15 }));
  it('never permits analytics through persisted user input', () => {
    localStorage.setItem('k3ncrypt:privacy:v1', JSON.stringify({ analytics: true, notificationMode: 'preview', mediaAutoDownload: true }));
    expect(readPrivacyPreferences()).toMatchObject({ analytics: false, notificationMode: 'preview', mediaAutoDownload: true });
    expect(writePrivacyPreferences({ ...readPrivacyPreferences(), analytics: false, notificationMode: 'generic', mediaAutoDownload: true }).analytics).toBe(false);
  });
  it('moves the old previews switch to one notification mode without ever upgrading to names', () => {
    localStorage.setItem('k3ncrypt:privacy:v1', JSON.stringify({ notificationPreviews: true }));
    expect(readPrivacyPreferences().notificationMode).toBe('preview');
    localStorage.setItem('k3ncrypt:privacy:v1', JSON.stringify({ notificationPreviews: false }));
    expect(readPrivacyPreferences().notificationMode).toBe('generic');
    localStorage.setItem('k3ncrypt:privacy:v1', JSON.stringify({ notificationsEnabled: true }));
    expect(readPrivacyPreferences().notificationMode).toBe('generic');
    localStorage.setItem('k3ncrypt:privacy:v1', JSON.stringify({ notificationMode: 'everything', notificationPreviews: false }));
    expect(readPrivacyPreferences().notificationMode).toBe('generic');
    // A saved mode wins over the old switch, and saving drops the old switch.
    localStorage.setItem('k3ncrypt:privacy:v1', JSON.stringify({ notificationMode: 'sender', notificationPreviews: true }));
    expect(readPrivacyPreferences().notificationMode).toBe('sender');
    writePrivacyPreferences({ ...readPrivacyPreferences(), notificationMode: 'generic' });
    expect(JSON.parse(localStorage.getItem('k3ncrypt:privacy:v1') ?? '{}')).not.toHaveProperty('notificationPreviews');
    expect(readPrivacyPreferences().notificationMode).toBe('generic');
  });
  it('keeps the idle lock at 15 minutes by default and accepts only the offered choices', () => {
    expect(readPrivacyPreferences().idleLockMinutes).toBe(15);
    for (const minutes of [0, 5, 15, 60] as const) { writePrivacyPreferences({ ...readPrivacyPreferences(), idleLockMinutes: minutes }); expect(readPrivacyPreferences().idleLockMinutes).toBe(minutes); }
    localStorage.setItem('k3ncrypt:privacy:v1', JSON.stringify({ idleLockMinutes: 7 }));
    expect(readPrivacyPreferences().idleLockMinutes).toBe(15);
  });
  it('a stale tab changing one setting keeps what another tab saved meanwhile', () => {
    expect(PRIVACY_PREFERENCES_KEY).toBe('k3ncrypt:privacy:v1');
    const staleTab = readPrivacyPreferences(); // opened earlier: generic, 15 minutes
    writePrivacyPreferences({ ...readPrivacyPreferences(), notificationMode: 'sender', idleLockMinutes: 5 }); // another tab
    // The stale tab now changes only blur; it must not write its old mode or idle time back.
    expect(staleTab.idleLockMinutes).toBe(15);
    const saved = updateStoredPrivacyPreferences({ blurSensitiveContent: true });
    expect(saved).toMatchObject({ notificationMode: 'sender', idleLockMinutes: 5, blurSensitiveContent: true, analytics: false });
    expect(readPrivacyPreferences()).toEqual(saved);
  });
  // Calls milestone 3: the connection helper stays off until the user turns it on.
  it('turns the connection helper on by default, also for people who never chose, and remembers turning it off', () => {
    localStorage.setItem('k3ncrypt:privacy:v1', 'null');
    expect(readPrivacyPreferences().connectionHelper).toBe(true);
    // Saved before 2026-11-29, when the default was off and nobody had chosen.
    localStorage.setItem('k3ncrypt:privacy:v1', JSON.stringify({ connectionHelper: false }));
    expect(readPrivacyPreferences().connectionHelper).toBe(true);
    writePrivacyPreferences({ ...readPrivacyPreferences(), connectionHelper: false });
    expect(readPrivacyPreferences().connectionHelper).toBe(false);
    writePrivacyPreferences({ ...readPrivacyPreferences(), connectionHelper: true, alwaysRelayCalls: true });
    expect(readPrivacyPreferences()).toMatchObject({ connectionHelper: true, alwaysRelayCalls: true });
  });
});
