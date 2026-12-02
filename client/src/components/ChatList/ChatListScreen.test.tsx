import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatListScreen } from './ChatListScreen';
import { MuteDialog } from './MuteDialog';
import type { ChatListEntry } from '../../product/chatListSnapshot';

const mockUseChat = jest.fn();
jest.mock('../../context/ChatContext', () => ({ useChat: () => mockUseChat() }));
jest.mock('../../theme/ThemeContext', () => ({ useTheme: () => ({ theme: 'paper' }) }));
jest.mock('./ChatListScreen.css', () => ({}));
jest.mock('../common/Avatar.css', () => ({}));

const room = (n: number) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const chat = (n: number, label: string, updatedAt = 1) => ({ version: 1 as const, roomId: room(n), controlCapability: 'a'.repeat(43), remoteAddress: `peer-${n}`, label, updatedAt, relationship: 'accepted' as const, bootstrapState: 'ESTABLISHED' as const });
const AT = Date.now() - 5 * 60_000;
const render = (extra: Record<string, unknown> = {}) => {
  mockUseChat.mockReturnValue({ channelHash: '', messages: [], conversations: [chat(1, 'Mira'), chat(2, 'Dad'), chat(3, 'Reyna')], unavailableConversations: [], sessionHealth: 'healthy', protocolMode: 'modern', ...extra });
  return renderToStaticMarkup(React.createElement(ChatListScreen, { onOpenConversation: () => undefined, onNewConversation: () => undefined, onOpenSettings: () => undefined }));
};
const entry = (at: number, preview: string, extra: Partial<ChatListEntry> = {}): ChatListEntry => ({ kind: 'text', preview, at, outgoing: false, ...extra });

describe('Gap 1 chat list rows', () => {
  it('shows every chat its saved last event with a relative time, newest first', () => {
    const html = render({ chatList: { [room(2)]: entry(AT, 'See you at six'), [room(3)]: entry(AT - 3 * 3_600_000, 'Missed voice call', { kind: 'call' }) } });
    expect(html).toContain('<bdi>See you at six</bdi>'); expect(html).toContain('>5m<');
    expect(html).toContain('Missed voice call'); expect(html).toContain('>3h<');
    const order = ['Dad', 'Reyna', 'Mira'].map((name) => html.indexOf(`>${name}<`));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(html.match(/Saved on this device/g)).toHaveLength(1);
  });
  it('marks your own last message: one tick once the relay has it, "Not sent" when it failed, no tick on calls', () => {
    expect(render({ chatList: { [room(1)]: entry(AT, 'On my way', { outgoing: true, delivery: 'sent' }) } })).toContain('u2-row__tick--sent');
    expect(render({ chatList: { [room(1)]: entry(AT, 'On my way', { outgoing: true, delivery: 'failed' }) } })).toContain('Not sent · ');
    const pending = render({ chatList: { [room(1)]: entry(AT, 'On my way', { outgoing: true, delivery: 'pending' }) } });
    expect(pending).not.toContain('u2-row__tick--sent'); expect(pending).toContain('Sending. ');
    expect(render({ chatList: { [room(1)]: entry(AT, 'Outgoing voice call', { kind: 'call', outgoing: true }) } })).not.toContain('u2-row__tick');
  });
  it('shows the open chat newest message when it is newer than the saved row, never a raw protected reference', () => {
    const html = render({ channelHash: room(1), messages: [{ id: 'x', sender: 'me', text: 'k3ncrypt-file-v1:abc', type: 'sent', timestamp: new Date(AT + 1000), delivery: 'accepted', relayAccepted: true }], chatList: { [room(1)]: entry(AT, 'Older') } });
    expect(html).toContain('Protected file'); expect(html).not.toContain('k3ncrypt-file'); expect(html).not.toContain('Older');
  });
  it('lists only chats muted right now under the muted filter data', () => {
    const html = render({ mutedChats: [room(3)], unreadCounts: { [room(3)]: 2 } });
    expect(html).toContain('u2-badge--muted');
  });
});

describe('mute dialog', () => {
  const dialog = (mutedStatus?: string) => renderToStaticMarkup(React.createElement(MuteDialog, { name: 'Mira', mutedStatus, onCancel: () => undefined, onChoose: () => undefined }));
  it('offers 8 hours, 1 week and Always, with 8 hours chosen first', () => {
    const html = dialog();
    expect(html).toContain('Mute Mira?'); expect(html).toContain('8 hours'); expect(html).toContain('1 week'); expect(html).toContain('Always');
    expect(html).toMatch(/checked="" value="8h"/); expect(html).not.toContain('Unmute');
    expect(html).toContain('Calls still ring');
  });
  it('preselects Always for an Always mute and nothing for a timed one, so OK cannot change it by accident', () => {
    const always = renderToStaticMarkup(React.createElement(MuteDialog, { name: 'Mira', mutedStatus: 'Muted', current: 'always', onCancel: () => undefined, onChoose: () => undefined }));
    expect(always).toMatch(/checked="" value="always"/); expect(always).not.toMatch(/checked="" value="8h"/);
    const timed = dialog('Muted until 9:30 PM');
    expect(timed).not.toContain('checked=""'); expect(timed).toMatch(/<button type="button" disabled="">OK<\/button>/);
  });
  it('offers Unmute and says how long while muted', () => {
    const html = dialog('Muted until 9:30 PM');
    expect(html).toContain('Unmute'); expect(html).toContain('Muted until 9:30 PM. Choose a new length, or unmute.');
  });
});
