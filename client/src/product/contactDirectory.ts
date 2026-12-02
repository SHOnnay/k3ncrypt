/**
 * Contacts screen sections. Presentation only: nothing here grants trust, changes a check or authorizes a call.
 * "Checked" needs the saved check to be verified AND unchanged, and the open chat's live identity (when known)
 * to agree; a changed security number always lands in Needs attention.
 */
import { contactDisplayName } from '../content/copy';
import { CHECK_PILL } from '../content/checkCopy';
import type { ChatContextType } from '../types';
import { authoritativeTerminal, plainConversationState, type ConversationDiagnostic } from './conversationEligibility';
import type { ConversationDescriptor } from './sessionStore';
import { cleanLine, foldText } from './searchText';

export type ContactSectionId = 'attention' | 'checked' | 'unchecked';
export type ContactTone = 'danger' | 'warning' | 'success' | 'muted';
export type AttentionReason = 'changed' | 'reinvite' | 'other';
/** The saved check per chat, as the chat context reports it. */
export type SavedCheck = ChatContextType['savedContactVerification'][string];

export interface DirectoryContact {
  key: string;
  roomId?: string;
  name: string;
  caption: string;
  tone: ContactTone;
  section: ContactSectionId;
  reason?: AttentionReason;
  /** Message opens the chat. False for an entry that can only be re-invited or removed, and for a changed number (Check again instead). */
  canOpen: boolean;
  /** A changed security number: the row offers Check again, which opens the check flow. */
  checkAgain: boolean;
  /** A second line for a saved chat that can't be reached right now (no section change). */
  note?: string;
  /** Archive / Remove / Edit name apply (a saved, readable record). */
  manageable: boolean;
  removable: boolean;
}

export interface LetterGroup { letter: string; contacts: DirectoryContact[] }
export interface DirectorySection { id: ContactSectionId; title: string; count: number; letters: boolean; groups: LetterGroup[] }
export interface ContactDirectory { sections: DirectorySection[]; total: number; matched: number }

export const SECTION_TITLES: Record<ContactSectionId, string> = { attention: 'Needs attention', checked: 'Checked', unchecked: 'Not checked yet' };
export const CHANGED_CAPTION = 'Security number changed · check again';
export const REINVITE_CAPTION = 'Needs a new invitation';
/** A–Z headers appear inside a section once it has more than this many people. */
export const LETTER_THRESHOLD = 8;

export interface LiveIdentity { verification?: string; changeStatus?: string; identityId?: string }
export interface DirectoryInput {
  /** Chats that open normally (classifySidebarConversations().chats). */
  chats: readonly ConversationDescriptor[];
  /** Saved entries that cannot open right now (classifySidebarConversations().unavailable). */
  unavailable: readonly ConversationDiagnostic[];
  /** Every saved descriptor, to know which entries are real local records. */
  saved: readonly ConversationDescriptor[];
  verification: Readonly<Record<string, SavedCheck>>;
  /** The open chat and its live identity, which wins over the saved check when it says less. */
  active?: { roomId: string; identity?: LiveIdentity };
  query?: string;
  /** Every diagnostic, including saved chats kept in the list while their server is unreachable. */
  availability?: readonly ConversationDiagnostic[];
}

/** Saved chats that stay listed while they can't be reached; they get a note, not a new section. */
const REACH_FAILURES = new Set(['NETWORK_FAILURE', 'SERVICE_NOT_READY', 'CONVERSATION_PREKEY_UNAVAILABLE', 'CONVERSATION_ROUTING_AUTHORIZATION_UNAVAILABLE']);
export const UNBOUND_CAPTION = 'Check this contact again to continue.';

const nameOf = (item: ConversationDescriptor): string => contactDisplayName(item.label, item.roomId, item.remoteDisplayName, item.localNickname);
const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

/** Header letter: the first letter without accents (É → E, Bangla stays Bangla), or # for digits, emoji and symbols. */
export const letterFor = (name: string): string => {
  const match = /^(\p{L}\p{M}*)/u.exec(cleanLine(name));
  if (!match) return '#';
  return match[1].normalize('NFD').replace(/[\u0300-\u036F]/g, '').toLocaleUpperCase().normalize('NFC');
};

/** Where one saved chat belongs. Never "checked" unless the saved check is verified and nothing says it changed. */
/** Saved values that do not mean a changed security number. Anything else (including a value added later) counts as changed. */
const NOT_CHANGED: ReadonlySet<string> = new Set(['verified', 'unverified', 'unknown']);
export const chatPlacement = (saved: SavedCheck | undefined, live?: LiveIdentity, bound = false): { section: ContactSectionId; caption: string; tone: ContactTone; reason?: AttentionReason } => {
  const liveChanged = !!live?.changeStatus && live.changeStatus !== 'unchanged';
  if ((saved !== undefined && !NOT_CHANGED.has(saved)) || liveChanged) return { section: 'attention', caption: CHANGED_CAPTION, tone: 'danger', reason: 'changed' };
  // A saved identity is recorded for this chat, yet no matching contact could be read: never quietly "not checked".
  if (saved === 'unknown' && bound && !live) return { section: 'attention', caption: UNBOUND_CAPTION, tone: 'warning', reason: 'other' };
  const liveChecked = live?.verification === 'verified' && live.changeStatus === 'unchanged';
  if (saved === 'verified' && (!live || liveChecked)) return { section: 'checked', caption: CHECK_PILL.checked, tone: 'success' };
  return { section: 'unchecked', caption: saved === 'unverified' || live?.verification === 'unverified' ? CHECK_PILL.unchecked : CHECK_PILL.unavailable, tone: 'muted' };
};

/** Words and tone for a saved entry that cannot open. */
export const attentionFor = (item: ConversationDiagnostic): { caption: string; tone: ContactTone; reason: AttentionReason } => {
  if (item.code === 'PINNED_IDENTITY_CHANGED') return { caption: CHANGED_CAPTION, tone: 'danger', reason: 'changed' };
  if (item.code && (item.code === 'CONVERSATION_INVITATION_EXPIRED' || authoritativeTerminal(item.code))) return { caption: REINVITE_CAPTION, tone: 'warning', reason: 'reinvite' };
  return { caption: plainConversationState(item), tone: 'warning', reason: 'other' };
};

const INVALID_RECORD = new Set(['CONVERSATION_RECORD_INVALID', 'CONVERSATION_LOCAL_RECORD_INVALID']);
const REASON_ORDER: Record<AttentionReason, number> = { changed: 0, reinvite: 1, other: 2 };

export const buildContactDirectory = (input: DirectoryInput): ContactDirectory => {
  const savedRooms = new Set(input.saved.map((item) => item.roomId));
  const everyone: DirectoryContact[] = [];
  for (const chat of input.chats) {
    const live = input.active && input.active.roomId === chat.roomId ? input.active.identity : undefined;
    const placement = chatPlacement(input.verification[chat.roomId], live, !!chat.remoteAddress && !!chat.remoteIdentityCommitment);
    const reach = input.availability?.find((item) => item.roomId === chat.roomId && !!item.code && REACH_FAILURES.has(item.code));
    everyone.push({ key: chat.roomId, roomId: chat.roomId, name: nameOf(chat), canOpen: placement.reason !== 'changed', checkAgain: placement.reason === 'changed', manageable: true, removable: true, ...(reach ? { note: plainConversationState(reach) } : {}), ...placement });
  }
  input.unavailable.forEach((item, index) => {
    const saved = !!item.roomId && savedRooms.has(item.roomId);
    const readable = saved && !(item.code && INVALID_RECORD.has(item.code));
    const attention = attentionFor(item);
    everyone.push({ key: item.roomId ?? `entry-${index}`, roomId: item.roomId, name: item.label, section: 'attention', canOpen: saved && attention.reason === 'other', checkAgain: saved && attention.reason === 'changed', manageable: false, removable: readable, ...attention });
  });
  const needle = foldText(input.query ?? '');
  const matchesQuery = (contact: DirectoryContact): boolean => {
    if (!needle) return true;
    const descriptor = contact.roomId ? input.saved.find((item) => item.roomId === contact.roomId) : undefined;
    const names = [contact.name, descriptor?.localNickname, descriptor?.remoteDisplayName, descriptor?.label];
    return names.some((name) => !!name && foldText(name).includes(needle));
  };
  const matched = everyone.filter(matchesQuery);
  const sections: DirectorySection[] = [];
  for (const id of ['attention', 'checked', 'unchecked'] as const) {
    const members = matched.filter((contact) => contact.section === id).sort((a, b) =>
      (id === 'attention' ? REASON_ORDER[a.reason ?? 'other'] - REASON_ORDER[b.reason ?? 'other'] : 0) || collator.compare(a.name, b.name));
    if (!members.length) continue;
    const letters = members.length > LETTER_THRESHOLD;
    const groups: LetterGroup[] = [];
    if (letters) {
      const byLetter = new Map<string, DirectoryContact[]>();
      for (const contact of members) { const letter = letterFor(contact.name); byLetter.set(letter, [...(byLetter.get(letter) ?? []), contact]); }
      for (const [letter, contacts] of byLetter) groups.push({ letter, contacts });
    } else groups.push({ letter: '', contacts: members });
    sections.push({ id, title: SECTION_TITLES[id], count: members.length, letters, groups });
  }
  return { sections, total: everyone.length, matched: matched.length };
};
