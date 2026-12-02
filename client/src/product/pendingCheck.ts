/**
 * Contacts → "Check again" for a chat that isn't open: open it, then show the check panel once that chat lands.
 * Memory only. Any other open, a different chat landing, lock, or 15 seconds forgets it.
 */
const WINDOW_MS = 15_000;

export class PendingCheck {
  private pending: { roomId: string; until: number } | undefined;
  request(roomId: string, now = Date.now()): void { this.pending = { roomId, until: now + WINDOW_MS }; }
  /** A conversation open begins: anything but the requested chat cancels the request. */
  opening(roomId: string): void { if (this.pending && this.pending.roomId !== roomId) this.pending = undefined; }
  /** The open chat changed. True means: show the check panel now. Any landing settles the request. */
  landed(channelHash: string, now = Date.now()): boolean {
    const pending = this.pending;
    if (!pending || !channelHash) return false;
    this.pending = undefined;
    return pending.roomId === channelHash && now < pending.until;
  }
  clear(): void { this.pending = undefined; }
  get waiting(): boolean { return this.pending !== undefined; }
}
