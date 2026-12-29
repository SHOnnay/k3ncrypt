import { createPrivateKey, sign, type KeyObject } from 'crypto';
import { readFileSync } from 'fs';
import type { WakePayload } from './privateWake';

/**
 * K3-901: a small client for the FCM HTTP v1 API, only what a content-free wake needs.
 *   token: https://developers.google.com/identity/protocols/oauth2/service-account
 *   send:  https://firebase.google.com/docs/reference/fcm/rest/v1/projects.messages/send
 *   codes: https://firebase.google.com/docs/reference/fcm/rest/v1/ErrorCode
 * Both addresses are fixed here. Nothing in the credentials file or in an answer can change where a request goes.
 */
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SEND_ORIGIN = 'https://fcm.googleapis.com';
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TOKEN_LIFETIME_S = 3600;
const REFRESH_BEFORE_MS = 5 * 60_000;
const MAX_ANSWER_BYTES = 64 * 1024;
const MAX_RETRY_DELAY_MS = 60_000;
const SEND_RETRY_DELAYS_MS = [0, 1_000, 2_000, 4_000];
const TOKEN_RETRY_DELAYS_MS = [100, 500, 1_500];

export type CredentialProblem = 'unreadable' | 'not-json' | 'not-service-account' | 'project' | 'address' | 'private-key' | 'token-uri';
/** Carries a fixed code only: never provider text, a credential, a registration token or an underlying error. */
export class PushProviderError extends Error {
  constructor(readonly code: string, readonly problem?: CredentialProblem) { super(code); this.name = 'PushProviderError'; }
}
const badCredentials = (problem?: CredentialProblem): PushProviderError => new PushProviderError('app/invalid-credential', problem);

export type ServiceAccount = { clientEmail: string; privateKey: KeyObject };
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
export const readServiceAccount = (path: string): ServiceAccount => {
  let text: string; let file: unknown; let privateKey: KeyObject;
  try { text = readFileSync(path, 'utf8'); } catch { throw badCredentials('unreadable'); }
  try { file = JSON.parse(text); } catch { throw badCredentials('not-json'); } // the parser's message quotes the file
  if (!isObject(file) || file.type !== 'service_account') throw badCredentials('not-service-account');
  if (typeof file.project_id !== 'string' || !file.project_id) throw badCredentials('project');
  if (typeof file.client_email !== 'string' || !/^[^\s@]{1,256}@[^\s@]{1,256}$/.test(file.client_email)) throw badCredentials('address');
  if (file.token_uri !== undefined && file.token_uri !== TOKEN_URL) throw badCredentials('token-uri');
  if (typeof file.private_key !== 'string') throw badCredentials('private-key');
  try { privateKey = createPrivateKey(file.private_key); } catch { throw badCredentials('private-key'); }
  if (privateKey.asymmetricKeyType !== 'rsa' || (privateKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw badCredentials('private-key');
  return { clientEmail: file.client_email, privateKey };
};

type Answer = { status: number; retryAfter: string | null; json?: unknown };
const RESET = ['ECONNRESET', 'UND_ERR_SOCKET'];
const TIMEOUT = ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'];
class ConnectionProblem extends Error { constructor(readonly kind: 'reset' | 'timeout' | 'other') { super(kind); } }

/** One POST. The time limit covers the connection, the headers and the body; a redirect is an answer, never followed. */
const post = async (url: string, headers: Record<string, string>, body: string, timeoutMs: number): Promise<Answer> => {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const response = await fetch(url, { method: 'POST', headers, body, redirect: 'manual', signal: abort.signal });
    const chunks: Uint8Array[] = []; let size = 0;
    if (response.body) for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > MAX_ANSWER_BYTES) { chunks.length = 0; break; } // leaving the loop cancels the rest; no JSON, judged by status
      chunks.push(chunk);
    }
    const answer: Answer = { status: response.status, retryAfter: response.headers.get('retry-after') };
    try { answer.json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* judged by its status */ }
    return answer;
  } catch (error) {
    const code = String((error as { cause?: { code?: unknown } } | null)?.cause?.code ?? (error as { code?: unknown } | null)?.code);
    throw new ConnectionProblem(abort.signal.aborted || TIMEOUT.includes(code) ? 'timeout' : RESET.includes(code) ? 'reset' : 'other');
  } finally { clearTimeout(timer); }
};

/** Server code (FCM-specific or canonical) to the code `classifyWakeFailure` knows. Anything else is unknown, thus permanent. */
const CODES = new Map<unknown, string>([
  ['UNREGISTERED', 'registration-token-not-registered'], ['NOT_FOUND', 'registration-token-not-registered'],
  ['INVALID_ARGUMENT', 'invalid-argument'],
  ['SENDER_ID_MISMATCH', 'mismatched-credential'], ['PERMISSION_DENIED', 'mismatched-credential'],
  ['UNAUTHENTICATED', 'third-party-auth-error'], ['THIRD_PARTY_AUTH_ERROR', 'third-party-auth-error'],
  ['QUOTA_EXCEEDED', 'message-rate-exceeded'], ['RESOURCE_EXHAUSTED', 'message-rate-exceeded'],
  ['UNAVAILABLE', 'server-unavailable'], ['INTERNAL', 'internal-error'],
]);
const STATUS_CODES = new Map([[400, 'invalid-argument'], [401, 'authentication-error'], [403, 'authentication-error'], [500, 'internal-error'], [503, 'server-unavailable']]);
const FCM_ERROR = 'type.googleapis.com/google.firebase.fcm.v1.FcmError';
/** The failure code of an answer, or undefined when FCM accepted the message. */
const failureOf = ({ status, json }: Answer): string | undefined => {
  if (json === undefined) return `messaging/${STATUS_CODES.get(status) ?? 'unknown-error'}`;
  const error = isObject(json) ? json.error : undefined;
  if (!error) return status >= 200 && status < 300 ? undefined : 'messaging/unknown-error';
  const details = isObject(error) && Array.isArray(error.details) ? error.details : [];
  const specific = details.find((entry) => isObject(entry) && entry['@type'] === FCM_ERROR) as { errorCode?: unknown } | undefined;
  return `messaging/${CODES.get(specific ? specific.errorCode : isObject(error) ? error.status : error) ?? 'unknown-error'}`;
};

/** Seconds or a date, as in RFC 9110. Undefined when absent, malformed or already past. */
const retryAfterMs = (value: string | null, now: number): number | undefined => {
  if (!value) return undefined;
  const wait = /^\d+$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - now;
  return wait > 0 ? wait : undefined;
};
/** protobuf Duration in JSON form: "60s", or nine decimals when there is a fraction. */
const duration = (ms: number): string => {
  const seconds = Math.floor(ms / 1000); const nanos = Math.floor((ms - seconds * 1000) * 1_000_000);
  return nanos > 0 ? `${seconds}.${String(nanos).padStart(9, '0')}s` : `${seconds}s`;
};
const pause = (ms: number): Promise<void> => ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();

export type FcmLimits = { sendTimeoutMs: number; tokenTimeoutMs: number };
export class FcmClient {
  private readonly sendUrl: string;
  private token?: { value: string; expiresAt: number };
  private refreshing?: Promise<string>;
  constructor(private readonly account: ServiceAccount, projectId: string, private readonly limits: FcmLimits = { sendTimeoutMs: 15_000, tokenTimeoutMs: 10_000 }) {
    if (!/^[A-Za-z0-9][A-Za-z0-9.:-]{0,127}$/.test(projectId)) throw badCredentials('project');
    this.sendUrl = `${SEND_ORIGIN}/v1/projects/${encodeURIComponent(projectId)}/messages:send`;
  }

  async send(registration: string, data: WakePayload, ttl: number, collapseKey?: string): Promise<void> {
    if (!Number.isFinite(ttl) || ttl < 0) throw new PushProviderError('messaging/invalid-payload');
    const deadline = Date.now() + ttl;
    const body = JSON.stringify({ message: { token: registration, data, android: { priority: 'high', ttl: duration(ttl), ...(collapseKey ? { collapse_key: collapseKey } : {}) } } });
    const access = await this.accessToken();
    for (let attempt = 0; ; attempt++) {
      let failure: string | undefined; let delay: number | undefined = SEND_RETRY_DELAYS_MS[attempt];
      try {
        const answer = await post(this.sendUrl, { authorization: `Bearer ${access}`, 'content-type': 'application/json; charset=utf-8' }, body, this.limits.sendTimeoutMs);
        failure = failureOf(answer);
        if (failure === undefined) return;
        // A refused access token is not used again. This send still fails; the next one starts with a new token.
        if (answer.status === 401 && this.token?.value === access) this.token = undefined;
        if (answer.status !== 503) delay = undefined;
        else if (delay !== undefined) delay = retryAfterMs(answer.retryAfter, Date.now()) ?? delay;
      } catch (error) {
        const kind = error instanceof ConnectionProblem ? error.kind : 'other';
        failure = kind === 'timeout' ? 'app/network-timeout' : 'app/network-error';
        if (kind === 'other') delay = undefined;
      }
      // A wake is worthless once it has expired, so a retry never starts after that.
      if (delay === undefined || delay > MAX_RETRY_DELAY_MS || Date.now() + delay >= deadline) throw new PushProviderError(failure);
      await pause(delay);
    }
  }

  private accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt - Date.now() > REFRESH_BEFORE_MS) return Promise.resolve(this.token.value);
    this.refreshing ??= this.exchange().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }
  private assertion(): string {
    const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');
    const iat = Math.floor(Date.now() / 1000);
    const unsigned = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iss: this.account.clientEmail, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + TOKEN_LIFETIME_S })}`;
    return `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), this.account.privateKey).toString('base64url')}`;
  }
  private async exchange(): Promise<string> {
    const body = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: this.assertion() }).toString();
    for (let attempt = 0; ; attempt++) {
      let retry: boolean;
      try {
        const { status, json } = await post(TOKEN_URL, { 'content-type': 'application/x-www-form-urlencoded' }, body, this.limits.tokenTimeoutMs);
        if (status === 200 && isObject(json) && typeof json.access_token === 'string' && /^[\x21-\x7e]+$/.test(json.access_token) &&
          typeof json.expires_in === 'number' && json.expires_in > 0) {
          this.token = { value: json.access_token, expiresAt: Date.now() + json.expires_in * 1000 };
          return this.token.value;
        }
        retry = status === 408 || status === 429 || status >= 500;
      } catch { retry = attempt < 2; }
      const delay = TOKEN_RETRY_DELAYS_MS[attempt];
      if (!retry || delay === undefined) throw badCredentials();
      await pause(delay);
    }
  }
}
