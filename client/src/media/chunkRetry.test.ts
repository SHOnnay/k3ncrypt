import { webcrypto } from 'crypto';
import { FileTransferWorkflow, FILE_LIMITS, type FileBinding, type FileStatus, type WireObject } from '@chat-e2ee/service';
import { HttpRateLimiter } from '../../../backend/middleware/httpRateLimiter';
import { rateLimitedRequest } from '../../../service/src/api/rateLimitedRequest';
import { HttpFileGateway } from './HttpFileGateway';

/** A 25 MiB file is about 205 requests; the relay allows 300, then 5 a second per address. One refused chunk must not cost the file. */
const chunk: WireObject = { nonce: 'AAAAAAAAAAAAAAAA', ciphertext: 'AAAAAAAAAAAAAAAAAAAAAAA' };
const ok = () => new Response(JSON.stringify(chunk));
const limited = (retryAfter?: string) => new Response('{"error":"Rate limit exceeded"}', { status: 429, headers: retryAfter === undefined ? {} : { 'Retry-After': retryAfter } });
const dropped = () => { throw new TypeError('Failed to fetch'); };
const originalFetch = globalThis.fetch; const originalXhr = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
beforeEach(() => { jest.useFakeTimers(); jest.spyOn(Math, 'random').mockReturnValue(0); });
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); globalThis.fetch = originalFetch; (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = originalXhr; });

const setup = (answers: (() => Response | Promise<Response>)[], proofAnswers: (() => void)[] = []) => {
  const sent: { url: string; proof: string; body?: unknown }[] = []; let proofs = 0;
  globalThis.fetch = jest.fn(async (url: string, init: RequestInit) => { sent.push({ url, proof: (init.headers as Record<string, string>)['X-Proof'], body: init.body }); return (answers.shift() ?? ok)(); }) as unknown as typeof fetch;
  const headers = jest.fn(async () => { proofAnswers.shift()?.(); return { 'X-Proof': String(++proofs) }; });
  return { gateway: new HttpFileGateway('https://relay.invalid', headers), sent, headers, abort: new AbortController() };
};
const outcome = <T>(promise: Promise<T>) => { const state: { value?: T; error?: Error & { safeDiagnosticCode?: string } } = {}; promise.then(value => { state.value = value; }, error => { state.error = error as Error; }); return state; };

describe('one chunk is repeated, not the file', () => {
  it('waits for Retry-After, then repeats the same download chunk with a fresh proof', async () => {
    const { gateway, sent, abort } = setup([() => limited('7')]); const result = outcome(gateway.chunk('id', 4, abort.signal));
    await jest.advanceTimersByTimeAsync(6_999); expect(sent).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1); expect(result.value).toEqual(chunk);
    expect(sent.map(item => [item.url.split('/').pop(), item.proof])).toEqual([['4', '1'], ['4', '2']]);
  });
  it('adds jitter after Retry-After, never before it', async () => {
    (Math.random as jest.Mock).mockReturnValue(0.999); const { gateway, sent, abort } = setup([() => limited('2')]); const result = outcome(gateway.chunk('id', 0, abort.signal));
    await jest.advanceTimersByTimeAsync(2_900); expect(sent).toHaveLength(1); await jest.advanceTimersByTimeAsync(100); expect(result.value).toEqual(chunk);
  });
  it('outlasts more refusals than the three quick repeats of other requests', async () => {
    const { gateway, sent, abort } = setup(Array.from({ length: 6 }, () => () => limited('1'))); const result = outcome(gateway.chunk('id', 0, abort.signal));
    await jest.advanceTimersByTimeAsync(60_000); expect(result.value).toEqual(chunk); expect(sent).toHaveLength(7); expect(new Set(sent.map(item => item.proof)).size).toBe(7);
  });
  it('gives up after a minute of refusals and says the service is busy', async () => {
    const { gateway, sent, abort } = setup(Array.from({ length: 200 }, () => () => limited('1'))); const result = outcome(gateway.chunk('id', 0, abort.signal));
    await jest.advanceTimersByTimeAsync(61_000); expect(result.error).toMatchObject({ message: 'Rate limit exceeded.', safeDiagnosticCode: 'FILE_RATE_LIMITED' });
    const calls = sent.length; expect(calls).toBeLessThanOrEqual(20); await jest.advanceTimersByTimeAsync(120_000); expect(sent).toHaveLength(calls); expect(jest.getTimerCount()).toBe(0);
  });
  it('does not wait for a Retry-After longer than its limit', async () => {
    const { gateway, sent, abort } = setup([() => limited('600')]); const result = outcome(gateway.chunk('id', 0, abort.signal));
    await jest.advanceTimersByTimeAsync(0); expect(result.error).toMatchObject({ safeDiagnosticCode: 'FILE_RATE_LIMITED' }); expect(sent).toHaveLength(1);
  });
  it.each([undefined, 'soon'])('uses its own short wait when Retry-After is %s', async header => {
    const { gateway, abort } = setup([() => limited(header)]); const result = outcome(gateway.chunk('id', 0, abort.signal));
    await jest.advanceTimersByTimeAsync(999); expect(result.value).toBeUndefined(); await jest.advanceTimersByTimeAsync(1); expect(result.value).toEqual(chunk);
  });
  it('repeats after a dropped connection, and after a body that breaks off', async () => {
    const broken = () => new Response(new ReadableStream({ start: controller => { controller.enqueue(new TextEncoder().encode('{"nonce"')); }, pull: controller => { controller.error(new TypeError('network error')); } }, { highWaterMark: 0 }));
    const { gateway, sent, abort } = setup([dropped, broken]); const result = outcome(gateway.chunk('id', 0, abort.signal));
    await jest.advanceTimersByTimeAsync(10_000); expect(result.value).toEqual(chunk); expect(sent).toHaveLength(3);
  });
  it('gives up after three dropped connections in a row, as a network failure', async () => {
    const { gateway, sent, abort } = setup(Array.from({ length: 9 }, () => dropped)); const result = outcome(gateway.chunk('id', 0, abort.signal));
    await jest.advanceTimersByTimeAsync(60_000); expect(result.error?.message).toBe('Network unavailable.'); expect(sent).toHaveLength(3);
  });
  it('repeats when only the proof was refused or dropped', async () => {
    const busy = () => { throw Object.assign(new Error('Rate limit exceeded'), { status: 429, retryAfterMs: 3_000 }); };
    const { gateway, sent, headers, abort } = setup([], [busy, dropped]); const result = outcome(gateway.chunk('id', 0, abort.signal));
    await jest.advanceTimersByTimeAsync(2_999); expect(headers).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(10_000); expect(result.value).toEqual(chunk); expect(headers).toHaveBeenCalledTimes(3); expect(sent).toHaveLength(1);
  });
  it('never repeats a refused proof, a relay refusal or a failed relay', async () => {
    const refused = () => { throw Object.assign(new Error('Device proof rejected.'), { status: 403 }); };
    const proof = setup([], [refused]); const first = outcome(proof.gateway.chunk('id', 0, proof.abort.signal)); await jest.advanceTimersByTimeAsync(60_000); expect(first.error).toBeDefined(); expect(proof.headers).toHaveBeenCalledTimes(1); expect(proof.sent).toHaveLength(0);
    for (const status of [403, 409, 410, 503]) { const { gateway, sent, abort } = setup([() => new Response('{}', { status })]); const result = outcome(gateway.chunk('id', 0, abort.signal)); await jest.advanceTimersByTimeAsync(60_000); expect(result.error).toBeDefined(); expect(sent).toHaveLength(1); }
  });
  it.each([['a refusal', () => limited('5')], ['a dropped connection', dropped]])('Cancel during the wait after %s stops at once and sends nothing more', async (_name, answer) => {
    const { gateway, sent, abort } = setup([answer]); const result = outcome(gateway.chunk('id', 0, abort.signal));
    await jest.advanceTimersByTimeAsync(500); expect(result.error).toBeUndefined(); abort.abort(); await jest.advanceTimersByTimeAsync(0);
    expect(result.error?.message).toBe('File canceled.'); expect(jest.getTimerCount()).toBe(0); await jest.advanceTimersByTimeAsync(60_000); expect(sent).toHaveLength(1);
  });
  it('repeats an upload chunk with the same bytes and nonce and an unused proof, one request at a time', async () => {
    const answers = ['drop', 429, 200]; const sent: { nonce: string; proof: string; bytes: string }[] = []; let open = 0; let most = 0;
    (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = class {
      status = 0; response?: ArrayBuffer; upload = {}; onload?: () => void; onerror?: () => void; private readonly headers: Record<string, string> = {};
      open() { /* recorded in send */ } abort() { /* not used */ }
      setRequestHeader(name: string, value: string) { this.headers[name] = value; }
      getAllResponseHeaders() { return this.status === 429 ? 'retry-after: 1\r\n' : ''; }
      send(body: ArrayBuffer) {
        most = Math.max(most, ++open); sent.push({ nonce: this.headers['X-K3ncrypt-File-Nonce'], proof: this.headers['X-Proof'], bytes: Buffer.from(body).toString('hex') });
        const answer = answers.shift(); setTimeout(() => { open--; if (answer === 'drop') return this.onerror?.(); this.status = answer as number; this.response = new TextEncoder().encode('{"ok":true}').buffer as ArrayBuffer; this.onload?.(); }, 50);
      }
    };
    const { gateway, abort } = setup([]); const result = outcome(gateway.put('id', 3, chunk, abort.signal, () => undefined));
    await jest.advanceTimersByTimeAsync(10_000); expect(result.value).toEqual({ ok: true }); expect(sent).toHaveLength(3); expect(most).toBe(1);
    expect(new Set(sent.map(item => item.nonce + item.bytes)).size).toBe(1); expect(new Set(sent.map(item => item.proof)).size).toBe(3);
  });
});

it.each([[2, 200], [4, 100]])('%s transfers at once from one address, %s chunks each, pass the relay limiter without a failure', async (people, chunks) => {
  const limiter = new HttpRateLimiter(300, 5); let refusals = 0;
  const admit = async (): Promise<Response> => { await new Promise(resolve => { setTimeout(resolve, 60); }); if (limiter.consume('home')) return ok(); refusals++; return limited('1'); };
  (Math.random as jest.Mock).mockRestore(); globalThis.fetch = admit as unknown as typeof fetch;
  // The same steps as the real proof request: three quick repeats, then an error with the status and the wait.
  const proof = async () => { const response = await rateLimitedRequest(admit); if (!response.ok) throw Object.assign(new Error('Rate limit exceeded'), { status: 429, retryAfterMs: 1_000 }); return { 'X-Proof': 'x' }; };
  const person = async () => { const gateway = new HttpFileGateway('https://relay.invalid', proof); for (let i = 0; i < chunks; i++) await gateway.chunk('id', i % 100, new AbortController().signal); return 'done'; };
  const result = outcome(Promise.all(Array.from({ length: people }, person)));
  await jest.advanceTimersByTimeAsync(20 * 60_000);
  expect(refusals).toBeGreaterThan(0); expect(result).toEqual({ value: Array(people).fill('done') });
}, 60_000);

it('a download that meets a 429 and a dropped connection finishes without fetching any finished chunk again', async () => {
  jest.useRealTimers(); const saved = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!; Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
  try {
    const fp = (c: string): string => 'K3 ' + Array(10).fill(c.repeat(4)).join(' ') + ' ' + c.repeat(3); const id = () => webcrypto.randomUUID();
    const from: FileBinding = { conversationId: id(), senderParticipantId: id(), recipientParticipantId: id(), senderIdentityReference: fp('A'), recipientIdentityReference: fp('B') };
    const to: FileBinding = { conversationId: from.conversationId, senderParticipantId: from.recipientParticipantId, recipientParticipantId: from.senderParticipantId, senderIdentityReference: fp('B'), recipientIdentityReference: fp('A') };
    const cache = async () => { const values = new Map<string, WireObject>(); return { get: async (i: string) => values.get(i), put: async (i: string, v: WireObject) => { values.set(i, v); }, clear: async () => undefined }; };
    let file!: FileStatus; const stored = new Map<number, WireObject>(); let reference = ''; const size = 2 * FILE_LIMITS.MAX_CHUNK_SIZE + 5;
    const sender = new FileTransferWorkflow({ create: async (b, fileSize) => { const createdAt = Date.now(); return structuredClone(file = { version: 2, context: { ...b, transferId: id(), fileSize, chunkSize: FILE_LIMITS.MAX_CHUNK_SIZE, chunkCount: 3 }, createdAt, expiresAt: createdAt + FILE_LIMITS.TRANSFER_EXPIRY, state: 'incomplete', indices: [] }); },
      status: async () => structuredClone(file), put: async (_id, index, value) => { if (index === 'manifest') file.manifest = value; else { stored.set(index, value); file.indices.push(index); } return structuredClone(file); }, complete: async () => { file.state = 'available'; return structuredClone(file); }, chunk: async () => { throw new Error('unused'); }, cancel: async () => undefined },
    async () => from, cache, async text => { reference = text; });
    await sender.send({ size, name: 'a.bin', type: 'application/octet-stream', read: async (_at, count) => new Uint8Array(count) });
    const asked: string[] = []; const trouble = [() => limited('1'), dropped];
    globalThis.fetch = (async (url: string) => { const tail = url.split('/').pop()!; if (!url.includes('/chunks/')) return new Response(JSON.stringify(file)); asked.push(tail); if (tail === '1' && trouble.length) return trouble.shift()!(); return new Response(JSON.stringify(stored.get(Number(tail)))); }) as unknown as typeof fetch;
    let written = 0; const receiver = new FileTransferWorkflow(new HttpFileGateway('https://relay.invalid', async () => ({})), async () => to, cache, async () => undefined);
    await expect(receiver.receive(reference, async () => ({ write: async bytes => { written += bytes.length; }, finish: async () => 'saved', discard: async () => undefined }))).resolves.toBe('saved');
    expect(asked).toEqual(['0', '1', '1', '1', '2']); expect(written).toBe(size);
  } finally { Object.defineProperty(globalThis, 'crypto', saved); }
}, 20_000);
