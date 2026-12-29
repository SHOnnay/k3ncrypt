import { STORAGE_CAPS } from '../db/storageCaps';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export type SignupLimits = { addressPerDay: number; globalPerHour: number; globalPerDay: number };

/**
 * Rolling limits on NEW accounts only.
 *  - addressPerDay 16: a family of six, each with a phone and a browser (12), plus four reinstalls in one evening.
 *  - globalPerHour 20: above one full family evening, so a single address cannot close signup for everyone.
 *  - globalPerDay 40: with rotating addresses and 8 devices for each account, filling the 2,000-device cap takes at least 6 days.
 * 0 closes signup. A higher global limit is harder to use up on purpose, but lets rotating addresses create more.
 */
export const signupLimits = (env: NodeJS.ProcessEnv = process.env): SignupLimits => {
  const read = (name: string, fallback: number): number => {
    const value = env[name]?.trim();
    if (!value) return fallback;
    if (!/^\d{1,4}$/.test(value) || Number(value) > STORAGE_CAPS.devices) throw new Error(`${name} must be a whole number from 0 to ${STORAGE_CAPS.devices}.`);
    return Number(value);
  };
  return {
    addressPerDay: read('K3NCRYPT_SIGNUP_ADDRESS_PER_DAY', 16),
    globalPerHour: read('K3NCRYPT_SIGNUP_GLOBAL_PER_HOUR', 20),
    globalPerDay: read('K3NCRYPT_SIGNUP_GLOBAL_PER_DAY', 40),
  };
};

/**
 * Fixed, so the answer does not tell a stranger when somebody else signed up. Above 5 s the web client does not retry
 * by itself, and 3600 s is the largest value the Android client reads.
 */
export const SIGNUP_RETRY_AFTER_SECONDS = 3600;

export class SignupRefusedError extends Error {
  constructor(readonly scope: 'address' | 'global') { super('SIGNUP_LIMIT'); }
}

/**
 * Address budgets live in memory only, under a salted hash, and are forgotten at a restart. The global budget is counted
 * from the creation times the account records already hold, so it survives a restart and nothing new is stored.
 */
export class SignupGate {
  private readonly byAddress = new Map<string, number[]>();
  private inFlight = 0;
  private fullUntil = 0;
  constructor(private readonly limits: SignupLimits, private readonly now: () => number = Date.now) {}

  /** `accountsSince` answers the creation times of accounts newer than the given time. `create` runs only when admitted. */
  async run<T>(key: string, accountsSince: (since: number) => Promise<number[]>, create: () => Promise<T>): Promise<T> {
    const now = this.now();
    for (const [address, times] of this.byAddress) if (times.every((at) => at <= now - DAY_MS)) this.byAddress.delete(address);
    const own = (this.byAddress.get(key) ?? []).filter((at) => at > now - DAY_MS);
    if (own.length >= this.limits.addressPerDay) throw new SignupRefusedError('address');
    if (now < this.fullUntil) throw new SignupRefusedError('global');
    // Taken before the first await, so parallel requests see each other. Signups already running count as accounts:
    // the global limit is never exceeded, and close to it a parallel request may be refused early.
    const others = this.inFlight;
    this.inFlight += 1;
    this.byAddress.set(key, [...own, now]);
    try {
      try { await this.admitGlobal(accountsSince, now, others); }
      catch (error) { this.giveBack(key, now); throw error; }
      // From here the slot is spent even if `create` fails: it can fail after the account record is written.
      return await create();
    } finally { this.inFlight -= 1; }
  }

  private async admitGlobal(accountsSince: (since: number) => Promise<number[]>, now: number, others: number): Promise<void> {
    const times = (await accountsSince(now - DAY_MS)).sort((a, b) => a - b);
    for (const [window, limit] of [[DAY_MS, this.limits.globalPerDay], [HOUR_MS, this.limits.globalPerHour]] as const) {
      const recent = times.filter((at) => at > now - window);
      if (recent.length + others < limit) continue;
      // Full without the ones still running: no need to ask the database again until a slot frees.
      if (limit > 0 && recent.length >= limit) this.fullUntil = Math.max(this.fullUntil, recent[recent.length - limit] + window);
      throw new SignupRefusedError('global');
    }
  }

  private giveBack(key: string, at: number): void {
    const times = [...(this.byAddress.get(key) ?? [])];
    const index = times.indexOf(at);
    if (index >= 0) times.splice(index, 1);
    if (times.length) this.byAddress.set(key, times); else this.byAddress.delete(key);
  }
}
