import { createHash, webcrypto } from 'crypto';
import { FileTransferWorkflow, type FileBinding, type FileStatus, type SealedFileCache, type WireObject } from '@chat-e2ee/service';
import { HttpFileGateway } from './HttpFileGateway';

/**
 * K3-209 D: with the writer flag off, a send must put exactly the same bytes on the wire as before the flag existed.
 * The snapshot was recorded with the code at 03937e4 (before any writer change). Randomness and time are fixed.
 */
const fp = (c: string): string => 'K3 ' + Array(10).fill(c.repeat(4)).join(' ') + ' ' + c.repeat(3);
const id = (n: number): string => `00000000-0000-4000-8000-00000000000${n}`;
const binding: FileBinding = { conversationId: id(1), senderParticipantId: id(2), recipientParticipantId: id(3), senderIdentityReference: fp('A'), recipientIdentityReference: fp('B') };
const CREATED = 1_700_000_000_000; const CHUNK = 256 * 1024;
const sha = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');

type Recorded = { method: string; url: string; headers: Record<string, string>; body: string | null };
const relay = () => {
  const requests: Recorded[] = []; let file: FileStatus;
  const answer = (method: string, url: string, headers: Record<string, string>, body?: BodyInit | null): FileStatus => {
    const bytes = body instanceof ArrayBuffer ? new Uint8Array(body) : undefined;
    requests.push({ method, url, headers, body: body == null ? null : bytes ? `${bytes.length} bytes ${sha(bytes)}` : url.endsWith('/create') ? body as string : `text ${sha(body as string)}` });
    if (url.endsWith('/create')) {
      const { fileSize } = JSON.parse(body as string) as { fileSize: number };
      file = { version: 2, context: { ...binding, transferId: id(4), fileSize, chunkSize: CHUNK, chunkCount: Math.ceil(fileSize / CHUNK) }, createdAt: CREATED, expiresAt: CREATED + 86_400_000, state: 'incomplete', indices: [] };
    } else if (url.endsWith('/manifest')) file.manifest = JSON.parse(body as string) as WireObject;
    else if (url.includes('/chunks/')) file.indices.push(Number(url.split('/').pop()));
    else if (url.endsWith('/complete')) file.state = 'available';
    return file;
  };
  return { requests, answer };
};
const cache = async (): Promise<SealedFileCache> => { const values = new Map<string, WireObject>(); return { get: async i => values.get(i), put: async (i, v) => { values.set(i, v); }, clear: async () => { values.clear(); } }; };

const saved = { crypto: Object.getOwnPropertyDescriptor(globalThis, 'crypto')!, fetch: globalThis.fetch, xhr: (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest };
afterEach(() => { Object.defineProperty(globalThis, 'crypto', saved.crypto); globalThis.fetch = saved.fetch; (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = saved.xhr; jest.restoreAllMocks(); });

const run = async (size: number, send: (workflow: FileTransferWorkflow, source: Parameters<FileTransferWorkflow['send']>[0]) => Promise<void>) => {
  const server = relay(); let next = 0;
  jest.spyOn(Date, 'now').mockReturnValue(CREATED + 1000);
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { subtle: webcrypto.subtle, randomUUID: () => id(9),
    getRandomValues: (target: Uint8Array) => { next++; for (let i = 0; i < target.length; i++) target[i] = (next * 31 + i) % 256; return target; } } });
  globalThis.fetch = (async (url: string, init: RequestInit) => new Response(JSON.stringify(server.answer(init.method!, url, init.headers as Record<string, string>, init.body)))) as unknown as typeof fetch;
  (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = class {
    status = 200; response?: ArrayBuffer; upload: { onprogress?: unknown } = {}; onload?: () => void; private method = ''; private url = ''; private readonly headers: Record<string, string> = {};
    open(method: string, url: string) { this.method = method; this.url = url; }
    setRequestHeader(name: string, value: string) { this.headers[name] = value; }
    getAllResponseHeaders() { return ''; }
    abort() { /* not used */ }
    send(body: ArrayBuffer) { const text = new TextEncoder().encode(JSON.stringify(server.answer(this.method, this.url, this.headers, body))); this.response = text.buffer as ArrayBuffer; setImmediate(() => this.onload?.()); }
  };
  let reference: string | undefined;
  const workflow = new FileTransferWorkflow(new HttpFileGateway('https://relay.invalid', async operation => ({ 'X-Proof': operation })), async () => binding, cache, async text => { reference = text; });
  await send(workflow, { size, name: 'photo.jpg', type: 'image/jpeg', read: async (at, count) => Uint8Array.from({ length: count }, (_, i) => (at + i) % 251) });
  return { phase: workflow.state.value.phase, failure: workflow.state.value.failure, reference, requests: server.requests };
};

describe('writer flag off: requests are the ones sent before the flag existed', () => {
  it.each([1, CHUNK + 7, 8 * 1024 * 1024])('a file of %s bytes', async size => {
    expect(await run(size, (workflow, source) => workflow.send(source))).toMatchSnapshot();
  }, 30_000);
  it('a retention choice that slips through changes nothing', async () => {
    const plain = await run(CHUNK + 7, (workflow, source) => workflow.send(source));
    expect(await run(CHUNK + 7, (workflow, source) => workflow.send(source, { largeFiles: false, retentionDays: 7 }))).toEqual(plain);
  });
  it('a file over 8 MiB is refused before any request', async () => {
    expect(await run(8 * 1024 * 1024 + 1, (workflow, source) => workflow.send(source))).toMatchSnapshot();
  });
});

describe('writer flag on', () => {
  const create = async (retentionDays: 1 | 3 | 7) => (await run(1, (workflow, source) => workflow.send(source, { largeFiles: true, retentionDays }))).requests[0].body!;
  it('1 day sends the same create as with the flag off', async () => {
    expect(await create(1)).toBe((await run(1, (workflow, source) => workflow.send(source))).requests[0].body);
  });
  it.each([3, 7] as const)('%s days adds only retentionDays', async days => {
    expect(JSON.parse(await create(days))).toEqual({ version: 2, binding, fileSize: 1, retentionDays: days });
  });
});
