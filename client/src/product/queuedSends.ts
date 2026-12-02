/**
 * Web gap 5 (Android K3-202 QueuedSend): Send may be pressed while a saved chat is still joining. The text waits
 * here, in memory only, and goes out exactly once through the normal encrypted send path when that same room is
 * joined. Nothing in this module encrypts, stores or sends: the caller does that, after the checks below.
 *
 * - One bounded queue per room; order is kept.
 * - An entry is taken out before it is sent, so a second join or reconnect cannot send it again.
 * - Lock, removing the chat or leaving the account drops entries (they were never stored).
 * - An entry is pinned to the contact and security number known when Send was pressed. If that changed by the
 *   time the room is joined, the entry is refused and nothing is sent; so is everything queued after it.
 * - A text that waited longer than QUEUED_SEND_MAX_AGE_MS is refused instead of sent late.
 */

export const MAX_QUEUED_SENDS_PER_ROOM = 20;
/** A text that waited longer than this is not sent automatically; it becomes "Not sent" with Retry. */
export const QUEUED_SEND_MAX_AGE_MS = 120_000;
export const QUEUED_SEND_ID_PREFIX = 'queued-';
/** Placeholders are memory-only and must never be written to saved history. */
export const isQueuedSendId = (id: string): boolean => id.startsWith(QUEUED_SEND_ID_PREFIX);
export const NOT_SENT_STILL_OPENING = 'Not sent — this chat is still opening.';
/**
 * A saved chat may be shown, and written to, before it joins only when this device's saved check state is plain
 * checked or not checked. A changed number (to be checked again) or an unknown state waits for the joined chat.
 */
export const openableWhileJoining = (savedVerification: string | undefined): boolean =>
  savedVerification === 'verified' || savedVerification === 'unverified';
export const QUEUED_SEND_FULL = 'Too many messages are waiting to send. Wait until this chat is connected.';

/** Who the text was meant for when Send was pressed. Only identifiers already saved on this device. */
export interface QueuedSendPin {
  readonly contactId: string;
  readonly identityId: string;
}

export interface QueuedSend {
  /** Local display id of the "Sending…" placeholder; never sent. */
  readonly id: string;
  readonly roomId: string;
  readonly text: string;
  readonly pin: QueuedSendPin;
  readonly queuedAt: number;
}

export class QueuedSends {
  private readonly rooms = new Map<string, QueuedSend[]>();
  private readonly flushing = new Set<string>();

  public constructor(private readonly newId: () => string = () => `${QUEUED_SEND_ID_PREFIX}${crypto.randomUUID()}`) {}

  public enqueue(roomId: string, text: string, pin: QueuedSendPin, now = Date.now()): QueuedSend {
    const queue = this.rooms.get(roomId) ?? [];
    if (queue.length >= MAX_QUEUED_SENDS_PER_ROOM) throw new Error(QUEUED_SEND_FULL);
    const entry: QueuedSend = { id: this.newId(), roomId, text, pin, queuedAt: now };
    this.rooms.set(roomId, [...queue, entry]);
    return entry;
  }

  /** Something for this room is waiting or being sent now; a new Send must queue behind it to keep order. */
  public busy(roomId: string): boolean {
    return (this.rooms.get(roomId)?.length ?? 0) > 0 || this.flushing.has(roomId);
  }

  public size(roomId?: string): number {
    if (roomId !== undefined) return this.rooms.get(roomId)?.length ?? 0;
    let total = 0;
    this.rooms.forEach((queue) => { total += queue.length; });
    return total;
  }

  /** Takes the oldest entry out. Once taken it is never handed out again. */
  public take(roomId: string): QueuedSend | undefined {
    const queue = this.rooms.get(roomId);
    if (!queue?.length) return undefined;
    const [first, ...rest] = queue;
    if (rest.length) this.rooms.set(roomId, rest); else this.rooms.delete(roomId);
    return first;
  }

  /** Takes every waiting entry of a room out, oldest first (the open ended without joining it). */
  public takeAll(roomId: string): QueuedSend[] {
    const queue = this.rooms.get(roomId) ?? [];
    this.rooms.delete(roomId);
    return queue;
  }

  /** Puts a taken, unsent entry back in front (the room stopped being ready before it was sent). */
  public putBack(entry: QueuedSend): void {
    this.rooms.set(entry.roomId, [entry, ...(this.rooms.get(entry.roomId) ?? [])]);
  }

  /** Lock or leaving the account: everything waiting is forgotten. Returns the dropped placeholder ids. */
  public dropAll(): string[] {
    const ids: string[] = [];
    this.rooms.forEach((queue) => queue.forEach((entry) => ids.push(entry.id)));
    this.rooms.clear();
    return ids;
  }

  /** Chats that no longer exist lose their waiting texts. Returns dropped entries by room. */
  public retainRooms(saved: ReadonlySet<string>): Map<string, string[]> {
    const dropped = new Map<string, string[]>();
    this.rooms.forEach((queue, roomId) => {
      if (saved.has(roomId)) return;
      dropped.set(roomId, queue.map((entry) => entry.id));
      this.rooms.delete(roomId);
    });
    return dropped;
  }

  public beginFlush(roomId: string): boolean {
    if (this.flushing.has(roomId)) return false;
    this.flushing.add(roomId);
    return true;
  }

  public endFlush(roomId: string): void { this.flushing.delete(roomId); }
}

export interface QueuedSendContact {
  readonly contactId?: string;
  readonly identityId?: string;
  readonly changeStatus?: string;
}

/**
 * The same identity conditions a normal send relies on, checked again at the moment of sending: the saved chat
 * still points at the pinned contact and number, and the joined room's contact is that contact, unchanged.
 */
export const queuedSendAllowed = (
  pin: QueuedSendPin,
  contact: QueuedSendContact | undefined,
  saved: { readonly remoteAddress?: string; readonly remoteIdentityCommitment?: string } | undefined,
): boolean => Boolean(contact && saved &&
  contact.changeStatus === 'unchanged' &&
  contact.contactId === pin.contactId && contact.identityId === pin.identityId &&
  saved.remoteAddress === pin.contactId && saved.remoteIdentityCommitment === pin.identityId);

export interface FlushHooks {
  /** The room is joined and selected right now (checked before every entry). */
  readonly ready: () => boolean;
  /** Re-check identity for this entry at sending time. */
  readonly allowed: (entry: QueuedSend) => Promise<boolean>;
  /** The normal encrypted send. Its own failure handling applies; the entry is not queued again. */
  readonly send: (entry: QueuedSend) => Promise<void>;
  readonly refused: (entry: QueuedSend) => void;
  /** Clock for the max-age rule; defaults to Date.now. */
  readonly now?: () => number;
}

/**
 * Sends a room's waiting texts in order, one at a time. A second call while one runs does nothing, so a join and
 * a reconnect arriving together cannot send anything twice. Returns how many entries were sent.
 */
export const flushQueuedSends = async (queue: QueuedSends, roomId: string, hooks: FlushHooks): Promise<number> => {
  if (!queue.beginFlush(roomId)) return 0;
  let sent = 0;
  try {
    for (;;) {
      if (!hooks.ready()) return sent;
      const entry = queue.take(roomId);
      if (!entry) return sent;
      const now = hooks.now ?? Date.now;
      let allowed = now() - entry.queuedAt <= QUEUED_SEND_MAX_AGE_MS;
      if (allowed) {
        try { allowed = await hooks.allowed(entry); } catch { allowed = false; }
        if (!hooks.ready()) { queue.putBack(entry); return sent; }
      }
      if (!allowed) {
        // Later texts never overtake a refused one: the rest of this room's queue is refused with it, in order.
        hooks.refused(entry);
        queue.takeAll(roomId).forEach((rest) => hooks.refused(rest));
        return sent;
      }
      try { await hooks.send(entry); } catch { /* the normal send path already shows the failure */ }
      sent += 1;
    }
  } finally {
    queue.endFlush(roomId);
  }
};
