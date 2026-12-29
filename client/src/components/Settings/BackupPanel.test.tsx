import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BackupPanel, WEB_NEVER_RECOVERABLE } from './BackupPanel';
import { SettingsPanel } from './SettingsPanel';
const mockChat = jest.fn();
jest.mock('../../context/ChatContext', () => ({ useChat: () => mockChat() }));
jest.mock('../../theme/ThemeContext', () => ({ useTheme: () => ({ theme: 'paper' }) }));
jest.mock('./SettingsPanel.css', () => ({}));
jest.mock('../common/Avatar.css', () => ({}));
jest.mock('../common/StatusPill.css', () => ({}));
jest.mock('../common/ThemeSwitcher.css', () => ({}));
jest.mock('../ChatList/ChatListScreen.css', () => ({}));
const state = { channelHash: '', profileDisplayName: 'Alice', protocolMode: 'modern', accountState: 'ready', conversations: [], syncStatus: 'ready', sessionHealth: 'healthy', permissionStatus: { microphone: 'unknown', camera: 'unknown' }, privacyPreferences: { notificationsEnabled: false, notificationPreviews: false, blurSensitiveContent: false, mutedConversations: [] } };
const backup = { hasKey: async () => false, lastBackupAt: async () => undefined, newKey: async () => { throw new Error('unused'); }, commit: async () => undefined, build: async () => { throw new Error('unused'); }, confirmSaved: async () => false };

it('offers Backup once in Settings, next to Devices', () => {
  mockChat.mockReturnValue(state);
  const markup = renderToStaticMarkup(createElement(SettingsPanel, { isOpen: true, onClose: () => undefined }));
  expect((markup.match(/<strong>Backup<\/strong>/g) ?? []).length).toBe(1);
  expect(markup.indexOf('<strong>Devices</strong>')).toBeLessThan(markup.indexOf('<strong>Backup</strong>'));
});

it('asks to unlock first when the vault is not open, and never offers restore', () => {
  const markup = renderToStaticMarkup(createElement(BackupPanel, {}));
  expect(markup).toContain('Unlock this device to make a backup.');
  expect(markup).not.toMatch(/Restore from backup/);
});

it('shows the key and backup actions, the not-yet-backed-up state and the never-recoverable list', () => {
  const markup = renderToStaticMarkup(createElement(BackupPanel, { backup }));
  expect(markup).toContain('Recovery key'); expect(markup).toContain('Not backed up yet'); expect(markup).toContain('Back up now');
  expect(markup).toContain('Restoring a backup in the web app is not available yet.');
  for (const item of WEB_NEVER_RECOVERABLE) expect(markup).toContain(item);
  expect(markup).not.toContain('recovery-words');
  expect(markup).not.toMatch(/Restore from backup/);
});

it('says how long a sent file stays on the server for every choice the sender has', () => {
  const files = WEB_NEVER_RECOVERABLE.find(item => item.startsWith('Files people sent you'));
  expect(files).toContain('1, 3 or 7 days'); expect(files).not.toContain('24 hours');
});
