import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SettingsPanel } from './SettingsPanel';
const mockChat = jest.fn();
jest.mock('../../context/ChatContext', () => ({ useChat: () => mockChat() }));
jest.mock('../../theme/ThemeContext', () => ({ useTheme: () => ({ theme: 'paper' }) }));
jest.mock('./SettingsPanel.css', () => ({}));
jest.mock('../common/Avatar.css', () => ({}));
jest.mock('../common/StatusPill.css', () => ({}));
jest.mock('../common/ThemeSwitcher.css', () => ({}));
jest.mock('../ChatList/ChatListScreen.css', () => ({}));
const state = { channelHash: 'room', profileDisplayName: 'Alice', protocolMode: 'modern', ownFingerprint: 'local-identity', accountState: 'ready', conversations: [], syncStatus: 'ready', sessionHealth: 'healthy', permissionStatus: { microphone: 'unknown', camera: 'denied' }, privacyPreferences: { notificationsEnabled: true, notificationMode: 'generic', blurSensitiveContent: false, mutedConversations: [] } };
const render = (initialView: 'privacy' | 'devices' | 'network' | 'verification' | 'advanced' | 'calls') => renderToStaticMarkup(createElement(SettingsPanel, { isOpen: true, initialView, onClose: () => undefined }));
beforeEach(() => mockChat.mockReturnValue(state));
it('separates implemented preferences from fixed properties and permission reports', () => {
  const markup = render('privacy');
  for (const heading of ['App protection', 'Notifications and previews', 'Screen privacy', 'Browser permissions', 'Data and external connections']) expect(markup).toContain(heading);
  expect(markup).not.toContain('Media auto-download');
  expect(markup).not.toContain('voice-note action');
  expect(markup).toContain('Not reported'); expect(markup).toContain('Blocked');
  expect((markup.match(/type="checkbox"/g) ?? []).length).toBe(2);
  // One notification mode, generic by default, matching Android.
  expect(markup).toMatch(/<select aria-label="Notification previews"[^>]*>/);
  expect(markup).toContain('<option value="generic" selected="">Generic: no name, no text</option>');
  expect(markup).toContain('Names and text appear only for checked contacts');
  expect(markup).toContain('doesn’t lock the app or prevent screenshots');
});
it('offers Lock now and the idle lock choices in Privacy, 15 minutes by default', () => {
  mockChat.mockReturnValue({ ...state, privacyPreferences: { ...state.privacyPreferences, idleLockMinutes: 15 }, lockNow: async () => undefined });
  const markup = render('privacy');
  expect(markup).toContain('>Lock now</button>');
  expect(markup).toMatch(/<select aria-label="Lock when idle"[^>]*>/);
  for (const label of ['Off', 'After 5 minutes', 'After 60 minutes']) expect(markup).toContain(`>${label}</option>`);
  expect(markup).toContain('<option value="15" selected="">After 15 minutes</option>');
  mockChat.mockReturnValue({ ...state, accountState: 'locked', lockNow: async () => undefined });
  expect(render('privacy')).not.toContain('>Lock now</button>');
});
it('never calls an HTTP service connection ready solely because device trust is ready', () => {
  mockChat.mockReturnValue({ ...state, isConnected: true, contactIdentity: { identityId: 'authenticated-peer', verification: 'unverified', changeStatus: 'unchanged' } });
  const markup = render('network');
  expect(markup).toContain('Service reachability'); expect(markup).toContain('Not checked');
  expect(markup).toContain('Secure connection ready'); expect(markup).toContain('This device’s approval');
  expect(markup).not.toContain('Secure conversation connected'); expect(markup).not.toContain('>Online<');
});
it('identifies this device by full identity instead of a routing address and never offers self-revoke', () => {
  mockChat.mockReturnValue({ ...state, userId: 'routing-address', deviceLifecycleState: { list: { devices: [
    { deviceId: 'different-device-id', publicIdentityReference: 'local-identity', state: 'active' },
    { deviceId: 'device-revoked', publicIdentityReference: 'old-identity', state: 'revoked' },
    { deviceId: 'device-pending', publicIdentityReference: 'pending-identity', state: 'approved_pending_confirmation' },
  ] } } });
  const markup = render('devices');
  expect(markup).toContain('This device'); expect(markup).toContain('You can’t remove the device you’re using from here');
  expect(markup).not.toContain('Approved device'); expect(markup).toContain('Revoked'); expect(markup).toContain('confirmation needed');
  expect((markup.match(/>Revoke<\/button>/g) ?? []).length).toBe(1);
  expect(markup).toContain('Adding another device isn’t available');
});
it('K3-803: "Always relay calls" can always be turned off again, even when no relay answered or the helper is off', () => {
  const calls = (connectionHelper: boolean, alwaysRelayCalls: boolean, turnConfigured = false) => {
    mockChat.mockReturnValue({ ...state, turnConfigured, privacyPreferences: { ...state.privacyPreferences, connectionHelper, alwaysRelayCalls } });
    return render('calls').match(/<input[^>]*aria-label="Always relay calls"[^>]*>/)?.[0];
  };
  expect(calls(true, true)).toContain('checked'); expect(calls(true, true)).not.toContain('disabled');
  expect(calls(false, true)).toContain('checked'); expect(calls(false, true)).not.toContain('disabled');
  expect(calls(false, false, true)).toContain('disabled');
  expect(calls(true, false)).toBeUndefined();
  calls(true, true); expect(render('calls')).toContain('If the relay can’t be reached, the call doesn’t start.');
});
it('does not invent an empty device list on read failure', () => {
  expect(render('devices')).toContain('Device list unavailable');
});
it('does not imply an unopened vault has working verification', () => {
  mockChat.mockReturnValue({ ...state, ownFingerprint: undefined, accountState: 'locked' });
  expect(render('verification')).toContain('Unlock this device');
  expect(render('verification')).not.toContain('Mark as verified');
});

it('does not equate an open invitation with an established encrypted conversation', () => {
  mockChat.mockReturnValue({ ...state, isConnected: true });
  expect(render('network')).toContain('Waiting for acceptance');
  expect(render('network')).not.toContain('Secure connection ready');
});
it('explains missing identity for an established saved conversation as unavailable, not a fresh invitation', () => {
  mockChat.mockReturnValue({ ...state, ownFingerprint: 'K3 AAAA CCCC_DDDD', conversations: [{ roomId: 'room', label: 'Saved peer', relationship: 'accepted' }] });
  expect(render('verification')).toContain('Not available right now');
  expect(render('verification')).not.toContain('They match');
});

it('hides cached identity comparison and device metadata when the vault is locked', () => {
  mockChat.mockReturnValue({ ...state, accountState: 'locked', deviceLifecycleState: { list: { devices: [{ deviceId: 'retained-private-device', publicIdentityReference: 'local-identity', state: 'active' }] } } });
  expect(render('verification')).not.toContain('Your verification QR payload');
  expect(render('devices')).not.toContain('retained-private-device');
  expect(render('devices')).toContain('Unlock required');
});

it('does not attach another room’s failed selection to the current conversation readiness', () => {
  mockChat.mockReturnValue({ ...state, isConnected: true, contactIdentity: { identityId: 'authenticated-peer', verification: 'unverified', changeStatus: 'unchanged' }, conversationOpenError: { roomId: 'other-room', code: 'CONVERSATION_ROOM_REMOVED' } });
  expect(render('network')).toContain('Secure connection ready');
  expect(render('network')).not.toContain('Recovery needed');
});

// M3l / P1-4: honest disclosure that the web app's code comes from the server each time.
it('explains in plain words that a compromised server could serve a changed web app', () => {
  mockChat.mockReturnValue(state);
  const markup = render('about' as never).replace(/<[^>]*>/g, ' ');
  expect(markup).toContain('If someone broke into that server, they could send a changed app that reads your messages before they are encrypted.');
  expect(markup).toContain('Checking your contacts would not show this.');
  expect(markup).toContain('use the K3NCRYPT Android app');
  expect(markup).not.toMatch(/fingerprint|payload|pinned/i);
});
// N1 item 7: Google delivers a wake-up, and the page must say it has no content.
it('says Google delivers a content-free wake-up on Android', () => {
  mockChat.mockReturnValue(state);
  const markup = render('about' as never).replace(/<[^>]*>/g, ' ');
  expect(markup).toContain('Google delivers a content-free wake-up');
  expect(markup).toContain('no names and no message text');
});
// UX A5: diagnostics live behind Settings → Advanced, not in the sidebar.
it('shows local data status and conversation codes under Advanced', () => {
  mockChat.mockReturnValue({ ...state, unavailableConversations: [{ roomId: 'r1', label: 'Old friend', code: 'CONTACT_REGISTRY_MISSING', state: 'local-incomplete' }],
    orphanedConversationRecords: { available: true, roomIds: ['orphan-1'] } });
  const markup = render('advanced');
  expect(markup).toContain('Advanced');
  expect(markup).toContain('Old friend'); expect(markup).toContain('CONTACT_REGISTRY_MISSING');
  expect(markup).toContain('Local data status');
});
it('shows the current conversation security details under Advanced', () => {
  mockChat.mockReturnValue({ ...state, contactIdentity: { identityId: 'peer', verification: 'verified', changeStatus: 'unchanged' } });
  const markup = render('advanced');
  expect(markup).toContain('This conversation'); expect(markup).toContain('Message path'); expect(markup).toContain('Relay');
  expect(markup).toContain('Relay acknowledgements are not signed peer receipts');
});
it('per-chat mute opens the same timed choices and says how long the chat stays muted', () => {
  const view = 'notifications' as unknown as 'privacy';
  mockChat.mockReturnValue({ ...state, setChatMuted: async () => undefined, muteTimes: {} });
  const off = render(view);
  expect(off).toMatch(/<button type="button" class="settings-row" aria-haspopup="dialog"[^>]*>.*Mute this conversation/);
  expect(off).not.toContain('Muted');
  mockChat.mockReturnValue({ ...state, setChatMuted: async () => undefined, muteTimes: { room: null }, mutedChats: ['room'] });
  expect(render(view)).toContain('Muted. Message sounds and notifications are silenced');
  mockChat.mockReturnValue({ ...state, setChatMuted: async () => undefined, muteTimes: { room: Date.now() - 1 }, mutedChats: [] });
  expect(render(view)).not.toContain('Muted');
});
