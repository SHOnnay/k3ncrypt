/** A failure that a repeat of the same request can cure: the relay's rate limit (`rate`) or a lost connection (`network`). */
export class TransientFileError extends Error {
  constructor(readonly kind: 'rate' | 'network', readonly retryAfterMs?: number) { super(kind === 'rate' ? 'Rate limit exceeded.' : 'Network unavailable.'); }
  get safeDiagnosticCode(): string | undefined { return this.kind === 'rate' ? 'FILE_RATE_LIMITED' : undefined; }
}

/** No new attempt starts later than this after the chunk's first one. */
const TOTAL_MS = 60_000;
/** Short enough that a transfer waiting for the shared limit is not starved by the others (four at once pass; see the test). */
const LONGEST_BACKOFF_MS = 4_000;
const LONGEST_RETRY_AFTER_MS = 30_000;
const NETWORK_ATTEMPTS = 3;
const JITTER_MS = 1_000;

const pause = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  const canceled = () => { clearTimeout(timer); reject(new Error('File canceled.')); };
  const timer = setTimeout(() => { signal.removeEventListener('abort', canceled); resolve(); }, ms);
  if (signal.aborted) canceled(); else signal.addEventListener('abort', canceled, { once: true });
});

/**
 * Repeats one chunk request, one attempt at a time, so a passing refusal does not cost the whole file. Safe to repeat: a
 * download only reads, and the relay takes the same sealed chunk twice as one. Waits at least Retry-After, plus jitter so
 * that several transfers behind one address do not come back together. Anything else than a transient failure ends it.
 */
export const retryChunk = async <T>(attempt: () => Promise<T>, signal: AbortSignal): Promise<T> => {
  const started = Date.now(); let rate = 0; let network = 0;
  for (;;) {
    try { return await attempt(); }
    catch (error) {
      if (!(error instanceof TransientFileError) || signal.aborted) throw error;
      const limited = error.kind === 'rate';
      if (!limited && ++network >= NETWORK_ATTEMPTS) throw error;
      const asked = error.retryAfterMs ?? 0; if (asked > LONGEST_RETRY_AFTER_MS) throw error;
      const wait = Math.max(asked, Math.min(LONGEST_BACKOFF_MS, 1_000 * 2 ** ((limited ? ++rate : network) - 1))) + Math.random() * JITTER_MS;
      if (Date.now() + wait - started > TOTAL_MS) throw error;
      await pause(wait, signal);
    }
  }
};
