/**
 * K3-307 session repair, relay side. A participant that could not decrypt a message asks the other participant to
 * start a fresh session. The relay forwards only "this room asks for a repair": no content, no ids, nothing stored.
 * Clients allow at most 3 repairs per contact per hour; the relay caps forwarding at RELAY_REPAIR_MAX_PER_HOUR per
 * sender per room as a backstop.
 */
export const RELAY_REPAIR_MAX_PER_HOUR = 6;
const HOUR_MS = 60 * 60_000;
const MAX_KEYS = 10_000;

export class SessionRepairLimiter {
  private readonly sent = new Map<string, number[]>();
  constructor(private readonly now: () => number = Date.now) {}

  allow(roomId: string, sender: string): boolean {
    const key = `${roomId}\u0000${sender}`;
    const now = this.now();
    const recent = (this.sent.get(key) ?? []).filter((at) => now - at < HOUR_MS);
    if (recent.length >= RELAY_REPAIR_MAX_PER_HOUR) { this.sent.set(key, recent); return false; }
    if (!this.sent.has(key) && this.sent.size >= MAX_KEYS) {
      // Independent check finding 8: drop pairs whose last forward is over an hour old before refusing anyone.
      for (const [k, times] of this.sent) if (!times.some((at) => now - at < HOUR_MS)) this.sent.delete(k);
      if (this.sent.size >= MAX_KEYS) return false;
    }
    recent.push(now);
    this.sent.set(key, recent);
    return true;
  }
}

export const sessionRepairLimiter = new SessionRepairLimiter();
