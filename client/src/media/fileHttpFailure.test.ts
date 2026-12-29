import { fileHttpFailure } from './fileHttpFailure';
import { HttpFileGateway } from './HttpFileGateway';
import type { FileBinding } from '@chat-e2ee/service';

it.each([undefined, '1', '4', '30', 'Wed, 21 Oct 2037 07:28:00 GMT', 'invalid'])('does not infer quota from Retry-After %s', async retry => {
  const error = await fileHttpFailure(new Response('{"error":"Rate limit exceeded"}', { status: 429, headers: retry ? { 'Retry-After': retry } : {} }));
  expect(error).toMatchObject({ message: 'Rate limit exceeded.', safeDiagnosticCode: 'FILE_RATE_LIMITED' });
});
it('requires an explicit server quota category; never reflects private error contents', async () => {
  expect(await fileHttpFailure(new Response('{"failure":"quota"}', { status: 429 }))).toMatchObject({ safeDiagnosticCode: 'FILE_QUOTA_EXCEEDED' });
  for (const body of ['not-json', '{"error":"private-value"}', '{"failure":"authorization"}', 'x'.repeat(2048)]) {
    const error = await fileHttpFailure(new Response(body, { status: 429 }));
    expect(error).toMatchObject({ safeDiagnosticCode: 'FILE_RATE_LIMITED' });
    expect(error.message).not.toContain('private-value');
  }
});
it.each([[401, 'FILE_AUTHORIZATION_FAILED'], [403, 'FILE_AUTHORIZATION_FAILED'], [503, 'FILE_SERVICE_UNAVAILABLE'], [502, 'FILE_SERVICE_UNAVAILABLE'], [504, 'FILE_SERVICE_UNAVAILABLE'], [410, 'FILE_TRANSFER_EXPIRED'], [409, 'FILE_SERVER_STATE_CONFLICT']])('classifies status %s with a fixed code', async (status, code) => {
  expect(await fileHttpFailure(new Response('private-server-details', { status: Number(status) }))).toMatchObject({ safeDiagnosticCode: code });
});
it('bounds stalled error-body processing and cancels its reader', async () => {
  jest.useFakeTimers();
  const canceled = jest.fn();
  const result = fileHttpFailure(new Response(new ReadableStream({ cancel: canceled }), { status: 429 }));
  await jest.advanceTimersByTimeAsync(1000);
  expect(await result).toMatchObject({ safeDiagnosticCode: 'FILE_RATE_LIMITED' });
  expect(canceled).toHaveBeenCalledTimes(1);
  jest.useRealTimers();
});
it('respects explicit retry delay, bounds attempts, and terminates allocation failure', async () => {
  jest.useFakeTimers();
  const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{"error":"Rate limit exceeded"}', { status: 429, headers: { 'Retry-After': '4' } }));
  try {
    const gateway = new HttpFileGateway('https://stage.invalid', async () => ({}));
    const result = gateway.create({} as FileBinding, 1, new AbortController().signal).catch(error => error);
    await jest.advanceTimersByTimeAsync(3999); expect(fetchMock).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1); expect(fetchMock).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(8000);
    expect(await result).toMatchObject({ safeDiagnosticCode: 'FILE_RATE_LIMITED' });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  } finally { fetchMock.mockRestore(); jest.useRealTimers(); }
});
it('does not retry quota, unavailable, authorization, or long-delay failures automatically', async () => {
  for (const [status, body, retry, code] of [[429, '{"failure":"quota"}', '', 'FILE_QUOTA_EXCEEDED'], [503, '{}', '', 'FILE_SERVICE_UNAVAILABLE'], [403, '{}', '', 'FILE_AUTHORIZATION_FAILED'], [429, '{}', '30', 'FILE_RATE_LIMITED']] as const) {
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(body, { status, headers: retry ? { 'Retry-After': retry } : {} }));
    try {
      const gateway = new HttpFileGateway('https://stage.invalid', async () => ({}));
      await expect(gateway.create({} as FileBinding, 1, new AbortController().signal)).rejects.toMatchObject({ safeDiagnosticCode: code });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally { fetchMock.mockRestore(); }
  }
});

// M2 (physical report: sends stuck on "Sending"): a request the server never answers must fail
// as a retryable network error after a bounded time, while a user cancel still reads as cancel.
it('times out a request that never answers and reports it as retryable network failure', async () => {
  jest.useRealTimers();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = jest.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    // Like real fetch: an already-aborted signal rejects at once.
    if (init?.signal?.aborted) { reject(new DOMException('aborted', 'AbortError')); return; }
    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  })) as typeof fetch;
  try {
    const gateway = new HttpFileGateway('http://relay.test', async () => ({}), 50);
    await expect(gateway.status('id', new AbortController().signal)).rejects.toThrow('Network unavailable.');
    const user = new AbortController();
    const pending = gateway.status('id', user.signal); user.abort();
    await expect(pending).rejects.toThrow('File canceled.');
  } finally { globalThis.fetch = originalFetch; }
});

it('also bounds a device-proof header request that never answers', async () => {
  jest.useRealTimers();
  const gateway = new HttpFileGateway('http://relay.test', () => new Promise(() => undefined), 50);
  await expect(gateway.status('id', new AbortController().signal)).rejects.toThrow('Network unavailable.');
});

// K3-209 D: 'limits' decides the 1-day retry, so only the relay's explicit category counts.
it('names a limits refusal, and only that one, apart from other conflicts', async () => {
  expect(await fileHttpFailure(new Response('{"failure":"limits"}', { status: 409 }))).toMatchObject({ message: 'File limits refused.', safeDiagnosticCode: 'FILE_LIMITS_REFUSED' });
  for (const body of ['{"failure":"conflict"}', '{"failure":"incomplete"}', 'not-json', '', 'x'.repeat(2048)]) expect(await fileHttpFailure(new Response(body, { status: 409 }))).toMatchObject({ message: 'File request rejected.', safeDiagnosticCode: 'FILE_SERVER_STATE_CONFLICT' });
  expect(await fileHttpFailure(new Response('{"failure":"limits"}', { status: 429 }))).toMatchObject({ safeDiagnosticCode: 'FILE_RATE_LIMITED' });
});
it('carries the time a full quota frees, only when it is a real time', async () => {
  const at = async (retryAt: unknown) => (await fileHttpFailure(new Response(JSON.stringify({ failure: 'quota', retryAt }), { status: 429 })) as Error & { retryAt?: number }).retryAt;
  expect(await at(1_700_000_000_000)).toBe(1_700_000_000_000);
  for (const bad of [undefined, null, '1700000000000', -1, 1.5, 9e15]) expect(await at(bad)).toBeUndefined();
  expect(await fileHttpFailure(new Response('{"failure":"limits","retryAt":1700000000000}', { status: 409 }))).not.toHaveProperty('retryAt');
});
