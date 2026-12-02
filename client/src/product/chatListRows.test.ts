import { clockRowTime, conversationRowPreview, relativeRowTime, rowEntry } from './chatListRows';
import { avatarHue, avatarInitial, buggedInitials } from '../components/common/Avatar';

jest.mock('../components/common/Avatar.css', () => ({}));
const now = new Date('2026-12-02T21:30:00Z');
const conversation = (extra: object = {}) => ({ version: 1 as const, roomId: 'r1', controlCapability: 'c', label: 'Mira', updatedAt: 1, relationship: 'accepted' as const, remoteAddress: 'a', bootstrapState: 'ESTABLISHED' as const, ...extra });
const ctx = { channelHash: 'r1', protocolMode: 'modern' as const, sessionHealth: 'healthy' as const, unavailable: [] };

describe('chat list row preview', () => {
  it('shows the last text of the open chat and a plain line for the others', () => {
    const latest = { id: '1', sender: 'Mira', text: 'Sending the contract', type: 'received' as const, timestamp: now };
    expect(conversationRowPreview(conversation(), { ...ctx, latest })).toBe('Sending the contract');
    expect(conversationRowPreview(conversation({ roomId: 'r2' }), { ...ctx, latest })).toBe('Saved on this device');
  });
  it('shows the saved last event of chats that are not open, and the newer of saved and live for the open one', () => {
    const saved = { kind: 'text' as const, preview: 'Saved line', at: now.getTime(), outgoing: false };
    expect(conversationRowPreview(conversation({ roomId: 'r2' }), { ...ctx, chatList: { r2: saved } })).toBe('Saved line');
    const older = { id: '1', sender: 'Mira', text: 'Older live', type: 'received' as const, timestamp: new Date(now.getTime() - 1) };
    const newer = { ...older, text: 'Newer live', timestamp: new Date(now.getTime() + 1) };
    expect(rowEntry('r1', { channelHash: 'r1', latest: older, chatList: { r1: saved } })?.preview).toBe('Saved line');
    expect(rowEntry('r1', { channelHash: 'r1', latest: newer, chatList: { r1: saved } })?.preview).toBe('Newer live');
    expect(rowEntry('r2', { channelHash: 'r1', latest: newer, chatList: {} })).toBeUndefined();
    // A state that needs attention still wins over the last event.
    expect(conversationRowPreview(conversation({ roomId: 'r2', bootstrapState: 'PENDING_REMOTE' }), { ...ctx, chatList: { r2: saved } })).toBe('Waiting for contact to accept');
  });
  it('never shows a raw protected reference for the open chat', () => {
    const latest = { id: '1', sender: 'me', text: 'k3ncrypt-file-v1:abc', type: 'sent' as const, timestamp: now };
    expect(conversationRowPreview(conversation(), { ...ctx, latest })).toBe('Protected file');
  });
  it('never claims more than the saved state says', () => {
    expect(conversationRowPreview(conversation({ bootstrapState: 'PENDING_REMOTE' }), ctx)).toBe('Waiting for contact to accept');
    expect(conversationRowPreview(conversation(), { ...ctx, sessionHealth: 'unhealthy' })).toBe('Secure connection needs renewing');
    expect(conversationRowPreview(conversation(), { ...ctx, pendingConversation: { roomId: 'r1' } })).toBe('Opening…');
  });
});

describe('row times', () => {
  it('uses relative times in Light and Dark', () => {
    expect(relativeRowTime(new Date(now.getTime() - 20_000), now)).toBe('now');
    expect(relativeRowTime(new Date(now.getTime() - 2 * 60_000), now)).toBe('2m');
    expect(relativeRowTime(new Date(now.getTime() - 3 * 3_600_000), now)).toBe('3h');
    expect(relativeRowTime(undefined, now)).toBe('');
  });
  it('uses 24 hour clock time today in Bugged', () => {
    expect(clockRowTime(new Date(2026, 11, 2, 21, 4), new Date(2026, 11, 2, 21, 30), 'en-US')).toMatch(/21:04/);
  });
});

describe('avatars', () => {
  it('picks a stable hue and the first letter with its marks', () => {
    expect(avatarHue('Mira')).toBe(avatarHue('Mira'));
    expect(avatarInitial('  mira')).toBe('M');
    expect(avatarInitial('রিনা')).toBe('রি');
    expect(avatarInitial('')).toBe('?');
  });
  it('gives Bugged two letters', () => {
    expect(buggedInitials('Mira')).toBe('MI');
    expect(buggedInitials('Olive Lane')).toBe('OL');
  });
});
