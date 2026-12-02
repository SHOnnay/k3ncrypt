import { CONNECTION_NOTICE_DELAY_MS, connectionNotice, connectionNoticeCopy, pendingUserWork } from './connectionStatus';

describe('quiet connecting notice (web gap 5, Android ConnectionNotice)', () => {
  it('says nothing while connected, whatever else is true', () => {
    expect(connectionNotice(true, 60_000, false, true)).toBe('none');
    expect(connectionNotice(true, 0, true, false)).toBe('none');
  });

  it('reconnects silently for the first 5 seconds, even offline and with work waiting', () => {
    expect(CONNECTION_NOTICE_DELAY_MS).toBe(5_000);
    expect(connectionNotice(false, 0, true, true)).toBe('none');
    expect(connectionNotice(false, 4_999, false, true)).toBe('none');
  });

  it('after 5 seconds shows Connecting only when something the person did is waiting', () => {
    expect(connectionNotice(false, 5_000, true, true)).toBe('connecting');
    expect(connectionNotice(false, 120_000, true, false)).toBe('none');
  });

  it('after 5 seconds says offline only when the browser says offline', () => {
    expect(connectionNotice(false, 5_000, false, false)).toBe('offline');
    expect(connectionNotice(false, 5_000, false, true)).toBe('offline');
  });

  it('uses calm words and never claims the contact is online', () => {
    expect(connectionNoticeCopy('offline')).toEqual({ label: 'You’re offline.', help: 'Messages will send when you’re back online.' });
    expect(connectionNoticeCopy('connecting')).toEqual({ label: 'Connecting…', help: 'Messages will send when you’re back online.' });
    for (const notice of ['offline', 'connecting'] as const) {
      // "back online" is about this device's network; nothing else may mention online.
      expect(JSON.stringify(connectionNoticeCopy(notice)).replace(/you’re back online/g, '')).not.toMatch(/online/i);
    }
  });

  it('counts waiting sends, moving files and typed drafts as pending work; settled history is not', () => {
    expect(pendingUserWork({})).toBe(false);
    expect(pendingUserWork({ draftTyped: true })).toBe(true);
    expect(pendingUserWork({ transferActive: true })).toBe(true);
    expect(pendingUserWork({ messages: [{ type: 'sent', delivery: 'pending' }] })).toBe(true);
    expect(pendingUserWork({ messages: [{ type: 'sent', delivery: 'pending', relayAccepted: true }] })).toBe(false);
    expect(pendingUserWork({ messages: [
      { type: 'received' }, { type: 'sent', delivery: 'accepted' }, { type: 'sent', delivery: 'failed' }, { type: 'sent', delivery: 'held' },
    ] })).toBe(false);
  });
});
