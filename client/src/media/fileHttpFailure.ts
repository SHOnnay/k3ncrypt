/** Only fixed categories escape this parser; never display or log server bodies. */
type Failure = { category?: 'quota' | 'limits'; retryAt?: number };
const readFailure = async (response: Response): Promise<Failure> => {
  const reader = response.body?.getReader();
  if (!reader) return {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = async (): Promise<Failure> => {
    let size = 0; let text = ''; const decoder = new TextDecoder();
    for (;;) {
      const part = await reader.read(); if (part.done) break;
      size += part.value.byteLength; if (size > 1024) return {};
      text += decoder.decode(part.value, { stream: true });
    }
    const value: unknown = JSON.parse(text + decoder.decode());
    if (!value || typeof value !== 'object' || !('failure' in value) || (value.failure !== 'quota' && value.failure !== 'limits')) return {};
    // K3-212: a full quota may say when space frees. Only a time a Date can show is kept.
    const retryAt = value.failure === 'quota' && 'retryAt' in value && Number.isSafeInteger(value.retryAt) ? value.retryAt as number : undefined;
    return { category: value.failure, ...(retryAt !== undefined && retryAt >= 0 && retryAt <= 8.64e15 ? { retryAt } : {}) };
  };
  try {
    return await Promise.race([read(), new Promise<Failure>(resolve => { timer = setTimeout(() => resolve({}), 1000); })]);
  } catch { return {}; }
  finally { clearTimeout(timer); void reader.cancel().catch(() => undefined); }
};

export const fileHttpFailure = async (response: Response): Promise<Error> => {
  const described = response.status === 429 || response.status === 409;
  const { category, retryAt } = described ? await readFailure(response) : {};
  const quota = response.status === 429 && category === 'quota';
  const limits = response.status === 409 && category === 'limits';
  if (!described) void response.body?.cancel().catch(() => undefined);
  const authorization = response.status === 401 || response.status === 403;
  const unavailable = response.status === 502 || response.status === 503 || response.status === 504;
  const message = authorization ? 'File authorization rejected.' : response.status === 429 ? quota ? 'File quota reached.' : 'Rate limit exceeded.' : response.status === 410 ? 'File expired.' : unavailable ? 'File service temporarily unavailable.' : limits ? 'File limits refused.' : 'File request rejected.';
  const safeDiagnosticCode = authorization ? 'FILE_AUTHORIZATION_FAILED' : response.status === 429 ? quota ? 'FILE_QUOTA_EXCEEDED' : 'FILE_RATE_LIMITED' : response.status === 410 ? 'FILE_TRANSFER_EXPIRED' : unavailable ? 'FILE_SERVICE_UNAVAILABLE' : limits ? 'FILE_LIMITS_REFUSED' : response.status === 409 ? 'FILE_SERVER_STATE_CONFLICT' : undefined;
  return Object.assign(new Error(message), { safeDiagnosticCode, ...(quota && retryAt !== undefined ? { retryAt } : {}) });
};
