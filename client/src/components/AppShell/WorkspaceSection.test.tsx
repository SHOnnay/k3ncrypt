import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ChatContextType } from '../../types';
import { WorkspaceSection } from './WorkspaceSection';
import { conversationDiagnostic } from '../../product/conversationEligibility';

const mockUseChat = jest.fn();

jest.mock('../../context/ChatContext', () => ({ useChat: () => mockUseChat() }));
jest.mock('./WorkspaceSection.css', () => ({}));
jest.mock('../common/Button.css', () => ({}));
jest.mock('../common/Avatar.css', () => ({}));
jest.mock('../Contacts/ContactsScreen.css', () => ({}));
jest.mock('../../theme/ThemeContext', () => ({ useTheme: () => ({ theme: 'paper' }) }));

const verifiedState = {
  conversations: [{ roomId: 'room-1', label: 'Contact' }],
  channelHash: 'room-1',
  isConnected: true,
  sessionHealth: 'healthy',
  protocolMode: 'modern',
  contactIdentity: { verification: 'verified', changeStatus: 'unchanged' },
  startCall: jest.fn().mockResolvedValue(undefined),
  startVideoCall: jest.fn().mockResolvedValue(undefined),
  callLifecycleState: 'idle', callActive: false,
  setContactNickname: jest.fn(),
};

const renderCalls = (overrides: Record<string, unknown> = {}): string => {
  mockUseChat.mockReturnValue({ ...verifiedState, ...overrides } as unknown as ChatContextType);
  return renderToStaticMarkup(React.createElement(WorkspaceSection, { section: 'calls', onOpenConversation: () => undefined, onNewConversation: () => undefined }));
};

const buttonMarkup = (markup: string, label: string): string => {
  const escaped = markup.match(new RegExp(`<button\\b(?=[^>]*aria-label="${label}")[^>]*>`));
  if (!escaped) throw new Error(`Missing button: ${label}`);
  return escaped[0];
};

it('separates actual verified contacts from invitations, unavailable and archived records without trusting a label', () => {
  const saved = { version: 1 as const, roomId: '00000000-0000-4000-8000-000000000001', label: 'Known friend', controlCapability: 'a'.repeat(43), updatedAt: 1, remoteAddress: 'saved-peer-address' };
  const pending = { ...saved, roomId: '00000000-0000-4000-8000-000000000002', label: 'Unaccepted invitation', relationship: 'invitation' as const, remoteAddress: undefined };
  const unknown = { ...saved, roomId: '00000000-0000-4000-8000-000000000003', label: 'Unknown saved label' };
  const archived = { ...saved, roomId: '00000000-0000-4000-8000-000000000004', label: 'Archived test', locallyArchived: true };
  mockUseChat.mockReturnValue({ ...verifiedState, accountState: 'ready', conversations: [saved, pending, unknown, archived], savedContactVerification: { [saved.roomId]: 'verified' }, unavailableConversations: [conversationDiagnostic(unknown, 'CONTACT_REGISTRY_MISSING'), { label: 'Invalid saved entry', state: 'local-incomplete', code: 'CONVERSATION_RECORD_INVALID' }] });
  const html = renderToStaticMarkup(React.createElement(WorkspaceSection, { section: 'contacts', onOpenConversation: () => undefined, onNewConversation: () => undefined }));
  // One checked chat; the two unavailable entries are in Needs attention, never in Checked.
  const checked = html.slice(html.indexOf('contacts-section--checked'));
  expect((checked.match(/class="contact-row /g) ?? [])).toHaveLength(1);
  expect(checked).toContain('Known friend');
  expect(html.indexOf('Needs attention')).toBeLessThan(html.indexOf('contacts-section--checked'));
  expect(html).not.toContain('contacts-section--unchecked');
  expect(html).toContain('Checked on this device');
  expect(html).toContain('aria-label="Checked"');
  // Bug A: own pending invitations live only on the Invite someone screen.
  expect(html).not.toContain('Unaccepted invitation');
  // UX A5: plain words and one action; codes live in Settings → Advanced.
  expect(html).toContain('Part of this chat’s saved data is missing, so it can’t open.');
  expect(html).toContain('More actions for Unknown saved label');
  expect(html).not.toContain('More actions for Invalid saved entry');
  expect(html).not.toContain('CONTACT_REGISTRY_MISSING'); expect(html).not.toContain('Technical details');
  expect(html).toContain('Archived conversations (1)');
  expect(html).toContain('Restore conversation Archived test');
  expect(html).not.toContain('Archive conversation Invalid saved entry');
  expect(html).not.toContain('Remove conversation Invalid saved entry');
});

describe('Calls workspace launch controls', () => {
  it('exposes both verified call intents on the Calls page', () => {
    const markup = renderCalls();
    expect(markup).toContain('Voice call');
    expect(markup).toContain('Video call');
    expect(buttonMarkup(markup, 'Start audio call')).not.toContain('disabled');
    expect(buttonMarkup(markup, 'Start video call')).not.toContain('disabled');
  });

  it('does not let terminal status copy block another call', () => {
    for (const state of ['ended', 'rejected', 'cancelled', 'timeout', 'ice-failed', 'media-denied', 'signaling-failed']) {
      expect(buttonMarkup(renderCalls({ callLifecycleState: state, callActive: false }), 'Start audio call')).not.toContain('disabled');
    }
  });

  it('blocks unverified, changed, unhealthy, disconnected, and incompatible contacts', () => {
    const states: Array<[Record<string, unknown>, string]> = [
      [{ contactIdentity: { verification: 'unverified', changeStatus: 'unchanged' } }, 'Check this contact before calling.'],
      [{ contactIdentity: { verification: 'verified', changeStatus: 'changed-pending-review' } }, 'calls are paused until you check the new security number'],
      [{ contactIdentity: undefined }, 'couldn’t confirm the check right now'],
      [{ isConnected: false }, 'Waiting to connect. Try the call again in a moment'],
      [{ sessionHealth: 'renewal-pending' }, 'Waiting to connect. Try the call again in a moment'],
      [{ protocolMode: 'legacy' }, 'newer K3NCRYPT version'],
      [{ callLifecycleState: 'connected', callActive: true }, 'already in progress'],
    ];
    for (const [overrides, message] of states) {
      const markup = renderCalls(overrides);
      expect(buttonMarkup(markup, 'Start audio call')).toContain('disabled');
      expect(buttonMarkup(markup, 'Start video call')).toContain('disabled');
      expect(markup.toLowerCase()).toContain(message.toLowerCase());
    }
  });
});

// UX A8: real call history on the Calls page with Call back.
it('lists call history with direction, duration and a Call back action', () => {
  mockUseChat.mockReturnValue({ ...verifiedState, accountState: 'ready', conversations: [], savedConversations: [], refreshCallHistory: jest.fn(),
    callHistory: [
      { id: 'c2', roomId: 'r2', name: 'Bob', timestamp: new Date(Date.UTC(2026, 10, 3, 9, 30)), event: { mode: 'video', outcome: 'missed', direction: 'incoming' } },
      { id: 'c1', roomId: 'r1', name: 'Alice', timestamp: new Date(Date.UTC(2026, 10, 3, 9, 5)), event: { mode: 'audio', outcome: 'completed', direction: 'outgoing', durationSeconds: 125 } },
    ] });
  const html = renderToStaticMarkup(React.createElement(WorkspaceSection, { section: 'calls', onOpenConversation: () => undefined, onNewConversation: () => undefined }));
  expect(html).toContain('Recent calls');
  expect(html.indexOf('Bob')).toBeLessThan(html.indexOf('Alice'));
  expect(html).toContain('Missed video call'); expect(html).toContain('Outgoing voice call'); expect(html).toContain('2:05');
  expect(html).toContain('aria-label="Call back Bob (video)"'); expect(html).toContain('aria-label="Call back Alice (voice)"');
});
it('explains an empty call history plainly', () => {
  mockUseChat.mockReturnValue({ ...verifiedState, accountState: 'ready', conversations: [], savedConversations: [], refreshCallHistory: jest.fn(), callHistory: [] });
  const html = renderToStaticMarkup(React.createElement(WorkspaceSection, { section: 'calls', onOpenConversation: () => undefined, onNewConversation: () => undefined }));
  expect(html).toContain('No calls yet');
});
