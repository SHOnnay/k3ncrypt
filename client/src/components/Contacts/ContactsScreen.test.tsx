import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ContactsScreen } from './ContactsScreen';

const mockUseChat = jest.fn();
jest.mock('../../context/ChatContext', () => ({ useChat: () => mockUseChat() }));
jest.mock('../../theme/ThemeContext', () => ({ useTheme: () => ({ theme: 'paper' }) }));
jest.mock('./ContactsScreen.css', () => ({}));
jest.mock('../common/Avatar.css', () => ({}));

const room = (n: number) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const chat = (n: number, label: string) => ({ version: 1 as const, roomId: room(n), controlCapability: 'a'.repeat(43), remoteAddress: `peer-${n}`, label, updatedAt: n, relationship: 'accepted' as const, bootstrapState: 'ESTABLISHED' as const });
const render = (state: Record<string, unknown>, canCall: (roomId: string) => boolean = () => false) => {
  mockUseChat.mockReturnValue({ conversations: [], unavailableConversations: [], savedContactVerification: {}, channelHash: '', setContactNickname: jest.fn(), ...state });
  return renderToStaticMarkup(React.createElement(ContactsScreen, { onOpenConversation: () => undefined, onInvite: () => undefined, canCall, onCall: () => undefined }));
};

describe('Contacts screen', () => {
  it('shows Call only where calling is allowed now, and never a disabled Call button', () => {
    const state = { conversations: [chat(1, 'Mira'), chat(2, 'Dad')], savedContactVerification: { [room(1)]: 'verified', [room(2)]: 'verified' }, channelHash: room(1) };
    const html = render(state, (roomId) => roomId === room(1));
    expect(html).toContain('aria-label="Call Mira"');
    expect(html).not.toContain('aria-label="Call Dad"');
    expect(html).toContain('aria-label="Message Dad"');
    expect(render(state)).not.toMatch(/aria-label="Call /);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*aria-label="Call/);
  });

  it('offers the three ways to add people and puts row actions behind a menu button', () => {
    const html = render({ conversations: [chat(1, 'Mira')] });
    for (const label of ['Invite someone', 'Scan QR', 'Paste invite link']) expect(html).toContain(`aria-label="${label}"`);
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-label="More actions for Mira"');
    expect(html).not.toContain('Edit name');
  });

  it('has a friendly empty state with Invite as the main action', () => {
    const html = render({});
    expect(html).toContain('Your people will show up here');
    expect(html).toContain('class="contacts-cta"');
    expect(html).not.toContain('contacts-section');
  });

  it('never marks a changed contact checked', () => {
    const html = render({ conversations: [chat(1, 'Mira')], savedContactVerification: { [room(1)]: 'verified' }, channelHash: room(1), contactIdentity: { verification: 'verified', changeStatus: 'changed', identityId: 'x' } });
    expect(html).toContain('Security number changed · check again');
    expect(html).not.toContain('aria-label="Checked"');
    expect(html).not.toContain('contacts-section--checked');
  });
});
