import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { mapLimit, staleRooms, useChatSearch } from './useChatSearch';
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

describe('history reads', () => {
  it('never runs more than the limit at once and keeps order', async () => {
    let running = 0; let peak = 0;
    const out = await mapLimit([1, 2, 3, 4, 5, 6, 7], 3, async (value) => { running += 1; peak = Math.max(peak, running); await new Promise((resolve) => setTimeout(resolve, 2)); running -= 1; return value * 2; });
    expect(out).toEqual([2, 4, 6, 8, 10, 12, 14]);
    expect(peak).toBe(3);
  });
});

describe('which chats to read again', () => {
  const base = { openHasMessages: true, activity: () => 5, asOf: () => 5 as number | undefined };
  it('reads the open chat after a new session emptied the index, even though it has live messages', () => {
    expect(staleRooms(['open', 'other'], { ...base, openRoom: 'open', indexed: () => false })).toEqual(['open', 'other']);
  });
  it('skips the open chat once its live messages are indexed, and up-to-date chats', () => {
    expect(staleRooms(['open', 'other'], { ...base, openRoom: 'open', indexed: () => true })).toEqual([]);
  });
  it('reads a chat again when its activity is newer than what was indexed', () => {
    expect(staleRooms(['other'], { ...base, indexed: () => true, activity: () => 9 })).toEqual(['other']);
  });
});
