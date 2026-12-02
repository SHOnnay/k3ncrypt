import { deliverNotification, notificationPayload, notificationSenderName, type NotificationMode } from './notifications';
import { defaultPrivacyPreferences, type PrivacyPreferences } from './preferences';

const withMode = (notificationMode: NotificationMode): PrivacyPreferences => ({ ...defaultPrivacyPreferences, notificationMode });
const message = { kind: 'message' as const, conversationId: 'room', sender: 'Alice', preview: 'send password' };

describe('product notification privacy', () => {
  it('defaults to generic words: no sender, no content, even for a checked contact', () => {
    expect(defaultPrivacyPreferences.notificationMode).toBe('generic');
    expect(notificationPayload({ ...message, senderChecked: true }, defaultPrivacyPreferences)).toEqual({ title: 'K3NCRYPT', body: 'New message', tag: 'k3ncrypt:message:room', silent: false });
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
