import { CHANGED_CAPTION, REINVITE_CAPTION, UNBOUND_CAPTION, buildContactDirectory, chatPlacement, letterFor, type SavedCheck } from './contactDirectory';
import { conversationDiagnostic } from './conversationEligibility';
import type { ConversationDescriptor } from './sessionStore';

const room = (n: number) => `${n.toString(16).padStart(8, '0')}-1111-4111-8111-111111111111`;
const chat = (n: number, label: string, extra: Partial<ConversationDescriptor> = {}): ConversationDescriptor =>
  ({ version: 1, roomId: room(n), controlCapability: 'a'.repeat(43), remoteAddress: `peer-${n}`, label, updatedAt: n, relationship: 'accepted', bootstrapState: 'ESTABLISHED', ...extra }) as ConversationDescriptor;
/** The saved-check value for a changed security number, taken from the app's own diagnostic state. */
const NUMBER_CHANGED = conversationDiagnostic({ roomId: room(99), label: 'x' }, 'PINNED_IDENTITY_CHANGED').state as SavedCheck;
/** Any live status other than unchanged means the number changed. */
const LIVE_CHANGED = 'changed';
const names = (directory: ReturnType<typeof buildContactDirectory>, id: string) =>
  directory.sections.find((section) => section.id === id)?.groups.flatMap((group) => group.contacts.map((contact) => contact.name)) ?? [];

describe('contact sections', () => {
  it('orders Needs attention, Checked, Not checked yet and hides empty sections', () => {
    const chats = [chat(1, 'Mira'), chat(2, 'Dad'), chat(3, 'Reyna'), chat(4, 'Uncle')];
    const verification: Record<string, SavedCheck> = { [room(1)]: 'verified', [room(2)]: 'verified', [room(3)]: 'unverified', [room(4)]: NUMBER_CHANGED };
    const directory = buildContactDirectory({ chats, unavailable: [], saved: chats, verification });
    expect(directory.sections.map((section) => section.id)).toEqual(['attention', 'checked', 'unchecked']);
    expect(names(directory, 'checked')).toEqual(['Dad', 'Mira']);
    expect(names(directory, 'unchecked')).toEqual(['Reyna']);
    const uncle = directory.sections[0].groups[0].contacts[0];
    expect(uncle).toMatchObject({ name: 'Uncle', caption: CHANGED_CAPTION, tone: 'danger', reason: 'changed' });
    const onlyChecked = buildContactDirectory({ chats: [chat(1, 'Mira')], unavailable: [], saved: [chat(1, 'Mira')], verification: { [room(1)]: 'verified' } });
    expect(onlyChecked.sections.map((section) => section.id)).toEqual(['checked']);
  });

  it('never shows checked when the security number changed, saved or live', () => {
    expect(chatPlacement(NUMBER_CHANGED).section).toBe('attention');
    expect(chatPlacement('verified', { verification: 'verified', changeStatus: LIVE_CHANGED, identityId: 'x' })).toMatchObject({ section: 'attention', caption: CHANGED_CAPTION });
    expect(chatPlacement('verified', { verification: 'unverified', changeStatus: 'unchanged', identityId: 'x' }).section).toBe('unchecked');
    expect(chatPlacement('verified', { verification: 'unknown', identityId: 'x' }).section).toBe('unchecked');
    expect(chatPlacement('verified', { verification: 'verified', changeStatus: 'unchanged', identityId: 'x' }).section).toBe('checked');
    expect(chatPlacement('verified').section).toBe('checked');
    expect(chatPlacement('unverified').section).toBe('unchecked');
    expect(chatPlacement('unknown')).toMatchObject({ section: 'unchecked', caption: 'Not available yet' });
    expect(chatPlacement(undefined).section).toBe('unchecked');
  });

  it('uses the open chat live identity only for that chat', () => {
    const chats = [chat(1, 'Mira'), chat(2, 'Dad')];
    const directory = buildContactDirectory({ chats, unavailable: [], saved: chats, verification: { [room(1)]: 'verified', [room(2)]: 'verified' },
      active: { roomId: room(1), identity: { verification: 'verified', changeStatus: LIVE_CHANGED, identityId: 'id' } } });
    expect(names(directory, 'attention')).toEqual(['Mira']);
    expect(names(directory, 'checked')).toEqual(['Dad']);
  });

  it('puts expired or cut-off chats in Needs attention as "Needs a new invitation", changed first', () => {
    const expired = chat(5, 'Old friend');
    const gone = chat(6, 'Cousin');
    const broken = chat(7, 'Aunt');
    const unavailable = [conversationDiagnostic(expired, 'CONVERSATION_INVITATION_EXPIRED'), conversationDiagnostic(gone, 'CONVERSATION_REMOVED'), conversationDiagnostic(broken, 'CONTACT_REGISTRY_MISSING'), { label: 'Invalid saved entry', state: 'local-incomplete' as const, code: 'CONVERSATION_RECORD_INVALID' as const }];
    const chats = [chat(1, 'Zed')];
    const directory = buildContactDirectory({ chats, unavailable, saved: [...chats, expired, gone, broken], verification: { [room(1)]: NUMBER_CHANGED } });
    const attention = directory.sections[0].groups[0].contacts;
    expect(attention.map((contact) => contact.name)).toEqual(['Zed', 'Cousin', 'Old friend', 'Aunt', 'Invalid saved entry']);
    expect(attention[1]).toMatchObject({ caption: REINVITE_CAPTION, reason: 'reinvite', canOpen: false, checkAgain: false, removable: true, manageable: false });
    // A changed number offers Check again, not Message.
    expect(attention[0]).toMatchObject({ reason: 'changed', canOpen: false, checkAgain: true });
    expect(attention[3]).toMatchObject({ canOpen: true, checkAgain: false });
    expect(attention[3].caption).toBe('Part of this chat’s saved data is missing, so it can’t open.');
    expect(attention[4]).toMatchObject({ canOpen: false, removable: false });
  });

  it('adds A–Z letter groups only when a section has more than 8 people', () => {
    const eight = ['Ava', 'Ben', 'Cal', 'Dev', 'Eli', 'Fay', 'Gus', 'Hal'].map((name, n) => chat(n + 1, name));
    const few = buildContactDirectory({ chats: eight, unavailable: [], saved: eight, verification: {} });
    expect(few.sections[0]).toMatchObject({ letters: false, count: 8 });
    const nine = [...eight, chat(20, 'Émile'), chat(21, 'ana'), chat(22, '🌸 Flower'), chat(23, 'রিনা')];
    const many = buildContactDirectory({ chats: nine, unavailable: [], saved: nine, verification: {} });
    expect(many.sections[0].letters).toBe(true);
    const groups = many.sections[0].groups.map((group) => [group.letter, group.contacts.map((contact) => contact.name)]);
    expect(groups).toContainEqual(['A', ['ana', 'Ava']]);
    expect(groups).toContainEqual(['E', ['Eli', 'Émile']]);
    expect(groups).toContainEqual(['#', ['🌸 Flower']]);
    expect(groups).toContainEqual(['রি', ['রিনা']]);
  });

  it('filters by name or nickname, accent- and case-insensitive, Bangla and emoji safe', () => {
    const chats = [chat(1, 'Mira', { localNickname: 'Mimi' }), chat(2, 'José'), chat(3, 'রিনা'), chat(4, 'Sun 🌞')];
    const input = { chats, unavailable: [], saved: chats, verification: {} };
    expect(buildContactDirectory({ ...input, query: 'mira' }).matched).toBe(1);
    expect(buildContactDirectory({ ...input, query: 'MIMI' }).matched).toBe(1);
    expect(buildContactDirectory({ ...input, query: 'jose' }).matched).toBe(1);
    expect(buildContactDirectory({ ...input, query: 'রি' }).matched).toBe(1);
    expect(buildContactDirectory({ ...input, query: '🌞' }).matched).toBe(1);
    const none = buildContactDirectory({ ...input, query: 'zz' });
    expect(none).toMatchObject({ matched: 0, total: 4, sections: [] });
  });

  it('shows the nickname first', () => {
    const chats = [chat(1, 'Mira Rahman', { localNickname: 'Mimi' })];
    expect(names(buildContactDirectory({ chats, unavailable: [], saved: chats, verification: {} }), 'unchecked')).toEqual(['Mimi']);
  });

  it('letterFor strips accents and falls back to #', () => {
    expect(letterFor('élan')).toBe('E');
    expect(letterFor('9 lives')).toBe('#');
    expect(letterFor('\u202Ebob')).toBe('B');
  });

  it('notes a saved chat that cannot be reached right now without moving it', () => {
    const chats = [chat(1, 'Mira'), chat(2, 'Dad')];
    const directory = buildContactDirectory({ chats, unavailable: [], saved: chats, verification: { [room(1)]: 'verified', [room(2)]: 'verified' },
      availability: [conversationDiagnostic(chats[0], 'NETWORK_FAILURE'), conversationDiagnostic(chats[1], 'CONVERSATION_PREKEY_UNAVAILABLE')] });
    const checked = directory.sections.find((section) => section.id === 'checked')!.groups[0].contacts;
    expect(checked.map((contact) => contact.note)).toEqual(['Couldn’t connect. It will try again.', 'Couldn’t connect. It will try again.']);
    expect(directory.sections.map((section) => section.id)).toEqual(['checked']);
  });

  it('puts an unknown check with a recorded identity in Needs attention', () => {
    const bound = chat(1, 'Mira', { remoteIdentityCommitment: 'commitment' } as Partial<ConversationDescriptor>);
    const loose = chat(2, 'Dad');
    const directory = buildContactDirectory({ chats: [bound, loose], unavailable: [], saved: [bound, loose], verification: { [room(1)]: 'unknown', [room(2)]: 'unknown' } });
    expect(directory.sections[0].groups[0].contacts[0]).toMatchObject({ name: 'Mira', caption: UNBOUND_CAPTION, canOpen: true });
    expect(names(directory, 'unchecked')).toEqual(['Dad']);
  });
});
