/**
 * K3-109: a tab whose build differs from the relay's asks for a reload. It never reloads by itself, says nothing when
 * either build is unknown (an old relay, a development build), and stays away while the person has work that a reload
 * would lose (see holdReloadNotice).
 */
const CHECK_GAP_MS = 10_000;
const SHOWN_KEY = 'k3ncrypt-stale-tab-shown';

export const validBuildId = (value: unknown): string | undefined =>
  typeof value === 'string' && /^[0-9a-f]{12}$/.test(value) ? value : undefined;

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' ? value as Record<string, unknown> : {};

/** The optional build id of the relay's /api/version answer. */
export const relayBuildId = (answer: unknown): string | undefined => validBuildId(record(answer).buildId);

export interface BundleHashInfo { readonly buildId?: string; readonly sha256: string }
/** K3-703: the published /bundle-hash.json, or undefined for anything else. */
export const bundleHashInfo = (answer: unknown): BundleHashInfo | undefined => {
  const { version, buildId, sha256 } = record(answer);
  return version === 1 && typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256) ? { buildId: validBuildId(buildId), sha256 } : undefined;
};

export interface StaleTabOptions {
  readonly ownId?: string;
  readonly fetchId: () => Promise<string | undefined>;
  /** Per-tab memory that survives a reload (session storage). Holds two build ids, nothing else. */
  readonly storage?: Pick<Storage, 'getItem' | 'setItem'>;
}

export class StaleTabWatch {
  private readonly listeners = new Set<() => void>();
  /** What the page before the last reload already asked for. The same again means the reload did not help. */
  private readonly alreadyAsked?: string;
  private relayId?: string;
  private dismissed?: string;
  private running = false;
  /** Asked for while a check was under way: that answer may still come from the relay before the deploy. */
  private again = false;
  private lastCheck?: number;
  private timer?: ReturnType<typeof setTimeout>;

  public constructor(private readonly options: StaleTabOptions) {
    try { this.alreadyAsked = options.storage?.getItem(SHOWN_KEY) ?? undefined; } catch { /* storage is blocked */ }
  }

  public readonly subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };

  public readonly stale = (): boolean => {
    const { ownId } = this.options;
    return Boolean(ownId && this.relayId && this.relayId !== ownId && this.pair() !== this.alreadyAsked && this.relayId !== this.dismissed);
  };

  /** Asks the relay, at most once in CHECK_GAP_MS: after a deploy every open chat reconnects at the same moment. */
  public readonly check = (): void => {
    if (!this.options.ownId || this.timer !== undefined) return;
    if (this.running) { this.again = true; return; }
    const wait = this.lastCheck === undefined ? 0 : CHECK_GAP_MS - (Date.now() - this.lastCheck);
    if (wait > 0) { this.timer = setTimeout(() => { this.timer = undefined; this.check(); }, Math.min(wait, CHECK_GAP_MS)); return; }
    this.running = true;
    this.lastCheck = Date.now();
    void this.options.fetchId().then((relayId) => this.change(() => { this.relayId = relayId; }), () => undefined)
      .finally(() => { this.running = false; if (this.again) { this.again = false; this.check(); } });
  };

  /** The notice is on screen: if a reload brings this same old page back, it is not shown for the same pair again. */
  public shown(): void { try { this.options.storage?.setItem(SHOWN_KEY, this.pair()); } catch { /* storage is blocked */ } }

  /** "Not now": quiet until the relay changes again. */
  public dismiss(): void { this.change(() => { this.dismissed = this.relayId; }); }

  private pair(): string { return `${this.options.ownId}:${this.relayId}`; }

  private change(apply: () => void): void {
    const before = this.stale(); apply();
    if (before !== this.stale()) this.listeners.forEach((listener) => listener());
  }
}

let holds = 0;
const holdListeners = new Set<() => void>();
const holdsChanged = (by: number): void => { holds += by; holdListeners.forEach((listener) => listener()); };
/** Work a reload would lose (unsent text, a file being chosen, moved or recorded) keeps the notice away. Release counts once. */
export const holdReloadNotice = (): (() => void) => {
  holdsChanged(1);
  let released = false;
  return () => { if (released) return; released = true; holdsChanged(-1); };
};
export const reloadNoticeHeld = (): boolean => holds > 0;
export const subscribeReloadHolds = (listener: () => void): (() => void) => { holdListeners.add(listener); return () => { holdListeners.delete(listener); }; };
