import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useChat } from '../../context/ChatContext';
import { useTheme } from '../../theme/ThemeContext';
import { Avatar } from '../common/Avatar';
import { U2Icon } from '../common/U2Icon';
import { contactDisplayName } from '../../content/copy';
import { classifySidebarConversations } from '../../product/conversationEligibility';
import { buildContactDirectory, type DirectoryContact, type DirectorySection } from '../../product/contactDirectory';
import { ConversationArchiveButton } from '../AppShell/ConversationArchiveButton';
import './ContactsScreen.css';

export type InviteEntry = 'invite' | 'scan' | 'join';

interface ContactsScreenProps {
  onOpenConversation: (roomId: string) => void;
  /** A changed security number: open the check flow for that contact. */
  onCheckContact?: (roomId: string) => void;
  onInvite: (entry: InviteEntry) => void;
  /** True only when the existing call readiness rules allow calling this contact right now. */
  canCall: (roomId: string) => boolean;
  onCall: (roomId: string) => void;
  callMessage?: string;
}

const SECTION_ICON: Record<DirectorySection['id'], 'not checked' | 'check' | 'shield'> = { attention: 'not checked', checked: 'check', unchecked: 'shield' };

/** The ⋯ menu on a row: Edit name, Archive, Remove. Arrow keys move, Escape and Tab close, focus returns to the button. */
const RowMenu: React.FC<{ contact: DirectoryContact; onEditName: () => void; onSettled: (ok: boolean, message?: string) => void }> = ({ contact, onEditName, onSettled }) => {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  useEffect(() => {
    if (!open) return undefined;
    const items = () => Array.from(wrap.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])') ?? []);
    items()[0]?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); setOpen(false); trigger.current?.focus(); return; }
      if (event.key === 'Tab') { setOpen(false); return; }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const list = items(); const at = list.indexOf(document.activeElement as HTMLElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? list.length - 1 : (at + (event.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length;
      list[next]?.focus();
    };
    const onPointer = (event: MouseEvent) => { if (!wrap.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('keydown', onKey); document.addEventListener('mousedown', onPointer);
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('mousedown', onPointer); };
  }, [open]);
  if (!contact.roomId || (!contact.manageable && !contact.removable)) return null;
  return <span className="contact-menu" ref={wrap}>
    <button type="button" ref={trigger} className="contact-action contact-action--more" aria-label={`More actions for ${contact.name}`} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
      onClick={() => setOpen((value) => !value)}><U2Icon name="more" size={18} /></button>
    {open && <div className="contact-menu__list" role="menu" id={menuId} aria-label={`Actions for ${contact.name}`}>
      {contact.manageable && <button type="button" role="menuitem" className="contact-menu__item" onClick={() => { setOpen(false); trigger.current?.focus(); onEditName(); }}>Edit name</button>}
      {contact.manageable && <ConversationArchiveButton menuItem className="contact-menu__item" roomId={contact.roomId} name={contact.name} onSettled={(ok, message) => { setOpen(false); onSettled(ok, message); }} />}
      {contact.removable && <ConversationArchiveButton menuItem className="contact-menu__item contact-menu__item--danger" roomId={contact.roomId} name={contact.name} verb="Remove" onSettled={(ok, message) => { setOpen(false); onSettled(ok, message); }} />}
    </div>}
  </span>;
};

/** Contacts: search, add people, then Needs attention / Checked / Not checked yet with A–Z headers in long sections. */
export const ContactsScreen: React.FC<ContactsScreenProps> = ({ onOpenConversation, onCheckContact = onOpenConversation, onInvite, canCall, onCall, callMessage }) => {
  const { theme } = useTheme();
  const bugged = theme === 'bugged';
  const { conversations, savedConversations = conversations, savedContactVerification = {}, unavailableConversations = [], channelHash, contactIdentity, setContactNickname } = useChat();
  const [query, setQuery] = useState('');
  const [notice, setNotice] = useState('');
  // After Archive or Remove the row may be gone: focus goes to the screen title, and any problem is said outside the menu.
  const settled = (ok: boolean, message?: string) => { setNotice(ok ? '' : message ?? ''); document.getElementById('contacts-title')?.focus(); };
  const groups = useMemo(() => classifySidebarConversations(savedConversations, unavailableConversations), [savedConversations, unavailableConversations]);
  const directory = useMemo(() => buildContactDirectory({
    chats: groups.chats, unavailable: groups.unavailable, saved: savedConversations, verification: savedContactVerification,
    active: channelHash ? { roomId: channelHash, identity: contactIdentity } : undefined, query, availability: unavailableConversations,
  }), [groups, savedConversations, savedContactVerification, channelHash, contactIdentity, query, unavailableConversations]);
  const trimmed = query.trim();

  const editName = (contact: DirectoryContact) => {
    const saved = savedConversations.find((item) => item.roomId === contact.roomId);
    if (!saved) return;
    const next = window.prompt('Contact nickname (saved only on this device; a name doesn’t show it’s really them)', saved.localNickname ?? saved.label);
    if (next !== null) void setContactNickname(saved.roomId, next).catch(() => window.alert('Could not save this contact nickname.'));
  };

  const row = (contact: DirectoryContact) => {
    // Call needs a checked contact AND the existing readiness rules; nothing else ever gets a Call button.
    const callable = !!contact.roomId && contact.canOpen && contact.section === 'checked' && canCall(contact.roomId);
    const open = contact.canOpen && contact.roomId ? () => onOpenConversation(contact.roomId!) : undefined;
    const check = contact.checkAgain && contact.roomId ? () => onCheckContact(contact.roomId!) : undefined;
    return <li key={contact.key} className={`contact-row contact-row--${contact.tone}${contact.roomId === channelHash ? ' contact-row--active' : ''}`}>
      {/* Pointer shortcut only; the Message button is the keyboard path. */}
      <div className="contact-row__who" onClick={open ?? check}>
        <Avatar label={contact.name} size="medium" />
        <span className="contact-row__copy">
          <span className="contact-row__name"><bdi>{contact.name}</bdi>{contact.section === 'checked' && <U2Icon name="check" size={15} title="Checked" className="contact-row__check" />}</span>
          <span className="contact-row__caption">{contact.tone === 'danger' && <U2Icon name="not checked" size={13} className="contact-row__alert" />}<span className="contact-row__caption-text">{contact.caption}</span></span>
          {contact.note && <span className="contact-row__note">{contact.note}</span>}
        </span>
      </div>
      <span className="contact-row__actions">
        {contact.reason === 'reinvite' && <button type="button" className="contact-action contact-action--text" onClick={() => onInvite('invite')} aria-label={`Invite ${contact.name} again`}>Invite again</button>}
        {check && <button type="button" className="contact-action contact-action--text contact-action--check" onClick={check} aria-label={`Check ${contact.name} again`}>Check again</button>}
        {open && <button type="button" className="contact-action" aria-label={`Message ${contact.name}`} title="Message" onClick={open}><U2Icon name="chats" size={18} /></button>}
        {callable && <button type="button" className="contact-action contact-action--call" aria-label={`Call ${contact.name}`} title="Voice call" onClick={() => onCall(contact.roomId!)}><U2Icon name="calls" size={18} /></button>}
        <RowMenu contact={contact} onEditName={() => editName(contact)} onSettled={settled} />
      </span>
    </li>;
  };

  return <main className="contacts" aria-label="Contacts">
    <div className="contacts-top">
      <header className="contacts-head">
        <span className="u2-brand-tile contacts-head__tile" aria-hidden="true"><img src="/branding/k3ncrypt-cluster-white.svg" alt="" /></span>
        <h1 id="contacts-title" tabIndex={-1}>{bugged ? 'contacts' : 'Contacts'}</h1>
        {directory.total > 0 && <span className="contacts-head__count">{bugged ? `${directory.total} entries` : `${directory.total} ${directory.total === 1 ? 'person' : 'people'}`}</span>}
      </header>
      <div className="contacts-search" role="search">
        <span className="contacts-search__prompt" aria-hidden="true">&gt;</span>
        <U2Icon name="search" size={18} className="contacts-search__icon" />
        <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => { if (event.key === 'Escape' && query) { event.preventDefault(); setQuery(''); } }}
          placeholder={bugged ? 'filter_' : 'Search name or nickname'} aria-label="Search contacts" autoComplete="off" spellCheck={false} enterKeyHint="search" />
        {query && <button type="button" className="contacts-search__clear" aria-label="Clear search" onClick={() => setQuery('')}><U2Icon name="close" size={14} /></button>}
      </div>
    </div>

    {directory.total > 0 && <div className="contacts-actions" role="group" aria-label="Add people">
      <button type="button" className="contacts-action contacts-action--primary" aria-label="Invite someone" onClick={() => onInvite('invite')}><span className="contacts-action__icon"><U2Icon name="person add" size={20} /></span><span className="contacts-action__glyph" aria-hidden="true">+</span><span className="contacts-action__label">Invite someone</span><span className="contacts-action__cmd" aria-hidden="true">invite</span></button>
      <button type="button" className="contacts-action" aria-label="Scan QR" onClick={() => onInvite('scan')}><span className="contacts-action__icon"><U2Icon name="qr" size={20} /></span><span className="contacts-action__glyph" aria-hidden="true">#</span><span className="contacts-action__label">Scan QR</span><span className="contacts-action__cmd" aria-hidden="true">scan_qr</span></button>
      <button type="button" className="contacts-action" aria-label="Paste invite link" onClick={() => onInvite('join')}><span className="contacts-action__icon"><U2Icon name="link" size={20} /></span><span className="contacts-action__glyph" aria-hidden="true">^</span><span className="contacts-action__label">Paste invite link</span><span className="contacts-action__cmd" aria-hidden="true">paste_link</span></button>
    </div>}
    {(callMessage || notice) && <p className="contacts-feedback" role="status">{notice || callMessage}</p>}

    {directory.sections.map((section) => <section key={section.id} className={`contacts-section contacts-section--${section.id}`} aria-labelledby={`contacts-${section.id}`}>
      <h2 className="contacts-section__title" id={`contacts-${section.id}`}>
        <U2Icon name={SECTION_ICON[section.id]} size={14} className="contacts-section__icon" />
        <span className="contacts-section__label">{section.title}</span>
        <span className="contacts-section__count">{section.count}<span className="u2-sr"> {section.count === 1 ? 'person' : 'people'}</span></span>
      </h2>
      {section.groups.map((group) => group.letter
        ? <div key={group.letter} className="contacts-letter-group" role="group" aria-labelledby={`contacts-${section.id}-${group.letter}`}>
          <h3 className="contacts-letter" id={`contacts-${section.id}-${group.letter}`}>{group.letter}</h3>
          <ul className="contacts-list">{group.contacts.map(row)}</ul>
        </div>
        : <ul key="all" className="contacts-list">{group.contacts.map(row)}</ul>)}
    </section>)}

    {directory.total === 0 && <div className="contacts-empty">
      <span className="contacts-empty__mark" aria-hidden="true"><img src="/branding/k3ncrypt-cluster-white.svg" alt="" /></span>
      <p className="contacts-empty__kicker" aria-hidden="true">$ ls ~/contacts · 0 entries</p>
      <h2>Your people will show up here</h2>
      <p>Invite someone you trust. When they join, check it’s really them, then talk, call and share files privately.</p>
      <button type="button" className="contacts-cta" onClick={() => onInvite('invite')}>Invite someone</button>
      <span className="contacts-empty__more"><button type="button" className="contacts-link" onClick={() => onInvite('scan')}>Scan QR</button><button type="button" className="contacts-link" onClick={() => onInvite('join')}>Paste invite link</button></span>
    </div>}
    {directory.total > 0 && directory.matched === 0 && <div className="contacts-empty contacts-empty--compact" role="status">
      <h2>No contacts match ‘{trimmed}’</h2>
      <p>Check the spelling, or invite them if they’re not here yet.</p>
      <button type="button" className="contacts-cta" onClick={() => onInvite('invite')}>Invite someone</button>
    </div>}

    {groups.archived.length > 0 && !trimmed && <details className="contacts-archived" aria-label="Archived conversations">
      <summary>Archived conversations ({groups.archived.length})</summary>
      <p>Hidden from ordinary lists on this device. History and checks are kept. Restoring visibility does not restore missing server access.</p>
      {groups.archived.map((item) => { const name = contactDisplayName(item.label, item.roomId, item.remoteDisplayName, item.localNickname);
        return <div className="contacts-archived__row" key={item.roomId}><Avatar label={name} size="small" /><strong>{name}</strong><ConversationArchiveButton roomId={item.roomId} name={name} restore className="contact-action contact-action--text" /></div>; })}
    </details>}
  </main>;
};
