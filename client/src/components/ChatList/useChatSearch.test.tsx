import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useChatSearch } from './useChatSearch';
import { sharedSearchIndex } from '../../product/messageSearch';

const mockUseChat = jest.fn();
jest.mock('../../context/ChatContext', () => ({ useChat: () => mockUseChat() }));

const Probe: React.FC = () => { useChatSearch(true); return null; };
const session = { isCurrent: () => true };
const render = (state: Record<string, unknown>) => {
  mockUseChat.mockReturnValue({ conversations: [], unavailableConversations: [], channelHash: '', messages: [], plaintextSession: session, ...state });
  renderToStaticMarkup(React.createElement(Probe));
};

describe('search index lifetime', () => {
  afterEach(() => sharedSearchIndex.clear());
  it('keeps the index while the same session is unlocked and forgets it on lock', () => {
    render({ accountState: 'ready' });
    sharedSearchIndex.setRoom('r1', [{ id: 'a', sender: 'x', text: 'contract', type: 'received', timestamp: new Date() }]);
    render({ accountState: 'ready' });
    expect(sharedSearchIndex.search('contract').total).toBe(1);
    render({ accountState: 'locked', plaintextSession: undefined });
    expect(sharedSearchIndex.messageCount).toBe(0);
  });
  it('forgets the index when another unlocked session starts', () => {
    render({ accountState: 'ready' });
    sharedSearchIndex.setRoom('r1', [{ id: 'a', sender: 'x', text: 'contract', type: 'received', timestamp: new Date() }]);
    render({ accountState: 'ready', plaintextSession: { isCurrent: () => true } });
    expect(sharedSearchIndex.messageCount).toBe(0);
  });
});
