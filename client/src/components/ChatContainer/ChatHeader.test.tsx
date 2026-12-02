import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ChatContextType } from '../../types';
import { ChatHeader } from './ChatHeader';

const mockUseChat = jest.fn();

jest.mock('../../context/ChatContext', () => ({ useChat: () => mockUseChat() }));
jest.mock('./SecurityVisibility.css', () => ({}));
jest.mock('./ChatHeader.css', () => ({}));
jest.mock('../common/Button.css', () => ({}));
jest.mock('../common/Avatar.css', () => ({}));
jest.mock('../common/StatusPill.css', () => ({}));

const verifiedState = {
  isConnected: true,
  channelHash: 'room-1',
  deleteChannel: jest.fn(),
  protocolMode: 'modern',
  sessionHealth: 'healthy',
  conversations: [{ roomId: 'room-1', label: 'Contact' }],
  contactIdentity: { verification: 'verified', changeStatus: 'unchanged' },
};

const renderHeader = (overrides: Record<string, unknown> = {}): string => {
  mockUseChat.mockReturnValue({ ...verifiedState, ...overrides } as unknown as ChatContextType);
  return renderToStaticMarkup(React.createElement(ChatHeader, { onStartCall: () => undefined, onStartVideoCall: () => undefined }));
};

const buttonMarkup = (markup: string, label: string): string => {
  const element = markup.match(new RegExp(`<button\\b(?=[^>]*aria-label="${label}")[^>]*>`));
  if (!element) throw new Error(`Missing button: ${label}`);
  return element[0];
};

describe('ChatHeader call launch controls', () => {
  it('exposes accessible audio and video launches for a verified, connected modern contact', () => {
    const markup = renderHeader();
    expect(markup).toContain('Contact · OOM1');
    expect(buttonMarkup(markup, 'Start audio call')).not.toContain('disabled');
    expect(buttonMarkup(markup, 'Start video call')).not.toContain('disabled');
    expect(markup).not.toContain('call-launch-reason');
  });

  it('blocks both call intents for an unverified or identity-changed contact with an announced reason', () => {
    const unverified = renderHeader({ contactIdentity: { verification: 'unverified', changeStatus: 'unchanged' } });
    expect(buttonMarkup(unverified, 'Start audio call')).toContain('disabled');
    expect(buttonMarkup(unverified, 'Start video call')).toContain('disabled');
    expect(unverified).toContain('Check this contact before calling.');
    expect(buttonMarkup(unverified, 'Start video call')).toContain('aria-describedby="call-launch-reason"');

    const changed = renderHeader({ contactIdentity: { verification: 'verified', changeStatus: 'changed-pending-review' } });
    expect(buttonMarkup(changed, 'Start video call')).toContain('disabled');
    expect(changed.toLowerCase()).toContain('security number changed');
  });

  it('reports upgrade, connection, and active-call blocks separately', () => {
    const legacy = renderHeader({ protocolMode: 'legacy' });
    expect(buttonMarkup(legacy, 'Start video call')).toContain('disabled');
    expect(legacy).toContain('Call requires a newer K3NCRYPT version.');

    const disconnected = renderHeader({ isConnected: false });
    expect(disconnected).toContain('Waiting to connect. Try the call again in a moment');

    mockUseChat.mockReturnValue({ ...verifiedState } as unknown as ChatContextType);
    const busy = renderToStaticMarkup(React.createElement(ChatHeader, { onStartCall: () => undefined, onStartVideoCall: () => undefined, disableStartCall: true }));
    expect(buttonMarkup(busy, 'Start audio call')).toContain('disabled');
    expect(busy).toContain('A call is already in progress.');
  });

  it('uses the saved contact name in pending and failed room-open status', () => {
    const pending = renderHeader({
      conversations: [...verifiedState.conversations, { roomId: 'room-2', label: 'Private contact', remoteDisplayName: 'Bob' }],
      pendingConversation: { roomId: 'room-2', operationId: 2 },
    });
    expect(pending).toContain('Opening Bob…');
    expect(pending).toContain('The current conversation remains active until it is ready.');

    const failed = renderHeader({
      conversations: [...verifiedState.conversations, { roomId: 'room-2', label: 'Private contact', remoteDisplayName: 'Bob' }],
      conversationOpenError: { roomId: 'room-2', operationId: 2, code: 'CONVERSATION_RESTORE_FAILED' },
    });
    expect(failed).toContain('Could not open Bob. Your current conversation remains open.');
  });
});

// UX A5: a connection that needs renewing gets one plain action.
it('offers one Review action when the secure connection needs renewing', () => {
  const markup = renderHeader({ sessionHealth: 'unhealthy' });
  expect(markup).toContain('Your secure connection with your contact needs renewing.');
  expect(markup).toMatch(/<button[^>]*>Review<\/button>/);
});

// UX A6: no share icon (it shared a URL with no invitation); Security details live in Settings → Advanced.
it('has no share icon and no Security details disclosure in the header', () => {
  Object.defineProperty(globalThis.navigator, 'share', { value: () => Promise.resolve(), configurable: true });
  try {
    const markup = renderHeader();
    expect(markup).not.toContain('chat-header__share-action');
    expect(markup).not.toContain('Share Link');
    expect(markup).not.toContain('Security details');
  } finally { delete (globalThis.navigator as unknown as Record<string, unknown>).share; }
});

describe('quiet connecting notice in the chat header (web gap 5)', () => {
  it('shows Connected while connected and stays silent right after a disconnect', () => {
    expect(renderHeader()).toContain('Connected');
    const disconnected = renderHeader({ isConnected: false });
    expect(disconnected).not.toContain('Connecting…');
    expect(disconnected).not.toContain('offline');
    expect(disconnected).not.toContain('aria-label="Connection"');
  });

  it('shows a saved chat that is still opening with no other chat open, without the switch notice', () => {
    const markup = renderHeader({ channelHash: '', openingRoomId: 'room-1', isConnected: false, contactIdentity: undefined,
      pendingConversation: { roomId: 'room-1', operationId: 1 }, savedContactVerification: { 'room-1': 'verified' } });
    expect(markup).toContain('Contact · OOM1');
    expect(markup).toContain('Encrypted chat');
    expect(markup).not.toContain('remains active');
    expect(markup).not.toContain('Connecting…');
    expect(buttonMarkup(markup, 'Start audio call')).toContain('disabled');
    expect(buttonMarkup(markup, 'Start audio call')).toContain('aria-describedby="call-launch-reason"');
    expect(markup).toContain('Opening this chat… Calls and Remove contact are available once it is connected.');
    expect(markup).toMatch(/<button type="button" class="chat-more-menu__delete" disabled="">/);
  });

  it('while opening, shows the saved check state as the normal header does, without a Check action', () => {
    const unchecked = renderHeader({ channelHash: '', openingRoomId: 'room-1', isConnected: false, contactIdentity: undefined,
      pendingConversation: { roomId: 'room-1', operationId: 1 }, savedContactVerification: { 'room-1': 'unverified' } });
    const normal = renderHeader({ contactIdentity: { verification: 'unverified', changeStatus: 'unchanged' } });
    const pill = (markup: string) => markup.match(/u2-pill--caption[^>]*>([^<]+)</)?.[1];
    expect(pill(unchecked)).toBeDefined();
    expect(pill(unchecked)).toBe(pill(normal));
    expect(unchecked).not.toContain('check-header-button');
  });
});
