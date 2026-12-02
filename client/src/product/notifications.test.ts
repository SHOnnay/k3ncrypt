import { browserNotificationBoundary, closeNotifications, openNotificationCount, deliverNotification, notificationPayload, notificationSenderName, notificationTag, type NotificationMode } from './notifications';
import { defaultPrivacyPreferences, type PrivacyPreferences } from './preferences';

const withMode = (notificationMode: NotificationMode): PrivacyPreferences => ({ ...defaultPrivacyPreferences, notificationMode });
const message = { kind: 'message' as const, conversationId: 'room', sender: 'Alice', preview: 'send password' };

describe('product notification privacy', () => {
  it('defaults to generic words: no sender, no content, even for a checked contact', () => {
    expect(defaultPrivacyPreferences.notificationMode).toBe('generic');
    expect(notificationPayload({ ...message, senderChecked: true }, defaultPrivacyPreferences)).toEqual({ title: 'K3NCRYPT', body: 'New message', tag: expect.stringMatching(/^k3ncrypt:message:/), silent: false });
  });

  describe.each<[NotificationMode, string, string]>([
    ['generic', 'New message', 'New message'],
    ['sender', 'New message from Alice', 'New message'],
    ['preview', 'Alice: send password', 'New message'],
  ])('mode %s', (mode, checkedBody, uncheckedBody) => {
    it('names or previews a checked contact only as the mode allows', () => expect(notificationPayload({ ...message, senderChecked: true }, withMode(mode))?.body).toBe(checkedBody));
    it('stays generic for a contact that is not checked', () => {
      expect(notificationPayload({ ...message, senderChecked: false }, withMode(mode))?.body).toBe(uncheckedBody);
      expect(notificationPayload(message, withMode(mode))?.body).toBe(uncheckedBody);
    });
    it('never puts the name or text in the title', () => expect(notificationPayload({ ...message, senderChecked: true }, withMode(mode))?.title).toBe('K3NCRYPT'));
  });

  it.each<[NotificationMode, boolean, string]>([
    ['generic', true, 'Incoming call'], ['sender', true, 'Incoming call from Alice'], ['preview', true, 'Incoming call from Alice'],
    ['generic', false, 'Incoming call'], ['sender', false, 'Incoming call'], ['preview', false, 'Incoming call'],
  ])('call alerts in mode %s (checked %s) read "%s"', (mode, senderChecked, body) => {
    expect(notificationPayload({ kind: 'incoming-call', conversationId: 'room', sender: 'Alice', senderChecked }, withMode(mode))?.body).toBe(body);
    expect(notificationPayload({ kind: 'missed-call', conversationId: 'room', sender: 'Alice', senderChecked }, withMode(mode))?.body).toBe(body.replace('Incoming', 'Missed'));
  });

  it('falls back to the name only when preview text is missing', () => expect(notificationPayload({ kind: 'group-message', conversationId: 'room', sender: 'Alice', senderChecked: true }, withMode('preview'))?.body).toBe('New group message from Alice'));
  it('stays generic for a checked contact with no local name', () => expect(notificationPayload({ kind: 'message', conversationId: 'room', sender: '  ', senderChecked: true }, withMode('sender'))?.body).toBe('New message'));
  it('bounds the name and the preview and strips control characters', () => {
    expect(notificationPayload({ ...message, sender: `A\u0007${'x'.repeat(100)}`, senderChecked: true }, withMode('sender'))?.body).toBe(`New message from A${'x'.repeat(39)}`);
    expect(notificationPayload({ ...message, preview: `a\nb${'y'.repeat(300)}`, senderChecked: true }, withMode('preview'))?.body).toBe(`Alice: ab${'y'.repeat(118)}`);
  });
  it('strips invisible format characters and line separators, and counts length in characters, not halves of one', () => {
    expect(notificationPayload({ ...message, sender: 'Al\u202Eice\u200B', senderChecked: true }, withMode('sender'))?.body).toBe('New message from Alice');
    expect(notificationPayload({ ...message, preview: 'a\u2028b\u2029c', senderChecked: true }, withMode('preview'))?.body).toBe('Alice: abc');
    const emoji = '\u{1F600}';
    expect(notificationPayload({ ...message, sender: emoji.repeat(50), senderChecked: true }, withMode('sender'))?.body).toBe(`New message from ${emoji.repeat(40)}`);
  });
  it('keeps emoji sequences joined (ZWJ, variation selector) while removing bidi overrides and zero-width spoofing characters', () => {
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'; const heart = '\u2764\uFE0F';
    expect(notificationPayload({ ...message, sender: `Mum ${family}`, preview: `love ${heart}`, senderChecked: true }, withMode('preview'))?.body).toBe(`Mum ${family}: love ${heart}`);
    expect(notificationPayload({ ...message, sender: '\u202EecilA\u202C\u200B\u200C\u2060\uFEFF\u2066x\u2069', senderChecked: true }, withMode('sender'))?.body).toBe('New message from ecilAx');
  });
  it('checks for file references after cleaning, so a hidden character cannot unmask one', () => expect(notificationPayload({ ...message, preview: '\u200Bk3ncrypt-media-v1:{"attachmentKey":[1]}', senderChecked: true }, withMode('preview'))?.body).toBe('Alice: Protected file'));
  it('never previews a file or media reference, which can carry key material', () => {
    expect(notificationPayload({ ...message, preview: 'k3ncrypt-media-v1:{"attachmentKey":[1,2]}', senderChecked: true }, withMode('preview'))?.body).toBe('Alice: Protected file');
    expect(notificationPayload({ ...message, preview: 'k3ncrypt-file-v2:{}', senderChecked: true }, withMode('preview'))?.body).toBe('Alice: Protected file');
  });
  it('marks incoming calls silent so the in-page ringtone is the only sound', () => expect(notificationPayload({ kind: 'incoming-call', conversationId: 'room' }, defaultPrivacyPreferences)?.silent).toBe(true));
  it('suppresses muted conversations and disabled notifications', () => { expect(notificationPayload({ kind: 'group-message', conversationId: 'room' }, { ...defaultPrivacyPreferences, mutedConversations: ['room'] })).toBeUndefined(); expect(deliverNotification({ kind: 'security' }, { ...defaultPrivacyPreferences, notificationsEnabled: false }, { show: jest.fn() })).toBe(false); });
  it('passes the click handler to the boundary', () => {
    const show = jest.fn(); const onClick = jest.fn();
    expect(deliverNotification({ kind: 'incoming-call', conversationId: 'room' }, defaultPrivacyPreferences, { show }, onClick)).toBe(true);
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ body: 'Incoming call' }), onClick);
  });
});

describe('notification sender name', () => {
  it('uses the local nickname, label or shared name', () => {
    expect(notificationSenderName({ label: 'Contact', localNickname: 'Mum' })).toBe('Mum');
    expect(notificationSenderName({ label: 'Dad' })).toBe('Dad');
    expect(notificationSenderName({ label: 'Contact', remoteDisplayName: 'Sis' })).toBe('Sis');
  });
  it('never falls back to a room-derived label', () => {
    expect(notificationSenderName({ label: 'Contact' })).toBeUndefined();
    expect(notificationSenderName(undefined)).toBeUndefined();
  });
  it('shares a tag between incoming and missed call alerts so the missed one replaces the ringing one', () => {
    expect(notificationPayload({ kind: 'incoming-call', conversationId: 'room' }, defaultPrivacyPreferences)?.tag).toBe(notificationPayload({ kind: 'missed-call', conversationId: 'room' }, defaultPrivacyPreferences)?.tag);
  });
});

describe('notification tags and closing', () => {
  it('never puts the room id in a tag; each room gets a random alias that lasts for this page only', () => {
    const tag = notificationPayload({ kind: 'message', conversationId: 'room-secret-id' }, defaultPrivacyPreferences)?.tag ?? '';
    expect(tag).not.toContain('room-secret-id');
    expect(notificationTag('message', 'room-secret-id')).toBe(tag);
    expect(notificationTag('message', 'other-room')).not.toBe(tag);
    expect(notificationTag('security', undefined)).toBe('k3ncrypt:security:account');
  });
  describe('browser boundary', () => {
    const created: { tag: string; close: jest.Mock; onclick?: () => void; onclose?: () => void }[] = [];
    beforeEach(() => {
      created.length = 0;
      class FakeNotification { static permission = 'granted'; close = jest.fn(() => this.onclose?.()); onclick?: () => void; onclose?: () => void; constructor(_title: string, public options: { tag: string }) { created.push(Object.assign(this, { tag: options.tag })); } }
      Object.defineProperty(globalThis, 'Notification', { value: FakeNotification, configurable: true });
    });
    afterEach(() => { closeNotifications(); delete (globalThis as { Notification?: unknown }).Notification; });
    it('closes alerts by tag, or all of them (on lock)', () => {
      const boundary = browserNotificationBoundary()!;
      boundary.show({ title: 'K3NCRYPT', body: 'Incoming call', tag: notificationTag('incoming-call', 'r1') });
      boundary.show({ title: 'K3NCRYPT', body: 'New message', tag: notificationTag('message', 'r1') });
      closeNotifications(notificationTag('missed-call', 'r1'));
      expect(created[0].close).toHaveBeenCalled(); expect(created[1].close).not.toHaveBeenCalled();
      closeNotifications();
      expect(created[1].close).toHaveBeenCalled();
    });
    it('keeps only the newest alert per tag, so the list cannot grow', () => {
      const boundary = browserNotificationBoundary()!;
      for (let i = 0; i < 50; i++) boundary.show({ title: 'K3NCRYPT', body: 'New message', tag: notificationTag('message', 'r1') });
      boundary.show({ title: 'K3NCRYPT', body: 'New message', tag: notificationTag('message', 'r2') });
      expect(openNotificationCount()).toBe(2);
    });
    it('closes the alert and runs the handler on click', () => {
      const onClick = jest.fn();
      browserNotificationBoundary()!.show({ title: 'K3NCRYPT', body: 'New message', tag: 't' }, onClick);
      created[0].onclick?.();
      expect(onClick).toHaveBeenCalled(); expect(created[0].close).toHaveBeenCalled();
    });
  });
});
