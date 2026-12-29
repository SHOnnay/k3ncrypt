/**
 * Test support only (left out of the production build): a loopback HTTP server that stands in for every Google host.
 * All TLS connections opened by this process are redirected to it and the host that was asked for is recorded, so the
 * tests see the real URLs, headers and bytes and nothing can reach the network, whatever HTTP client is in use.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import { connect, type AddressInfo, type Socket } from 'net';
import { generateKeyPairSync } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// The mutable module object: a namespace import would be a copy and could not be patched.
// eslint-disable-next-line
const tls = require('tls') as { connect: (...args: unknown[]) => Socket };

export type Hit = { host: string; method: string; path: string; headers: IncomingMessage['headers']; body: string };
export type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | 'hang' | 'reset';
type Responder = (hit: Hit, index: number) => Reply;

export const ACCESS = 'synthetic-access-value';
export const tokenReply = (access = ACCESS, expiresIn: unknown = 3600): Reply => ({ status: 200, body: { access_token: access, expires_in: expiresIn, token_type: 'Bearer' } });
export const sentReply = (): Reply => ({ status: 200, body: { name: 'projects/synthetic-project/messages/0:1' } });
/** The error body of the FCM v1 API: a canonical status plus, usually, the FCM-specific code. */
export const fcmError = (status: number, canonical: string, errorCode?: string, headers?: Record<string, string>): Reply => ({ status, headers, body: { error: {
  code: status, status: canonical, message: 'synthetic provider text that must never surface',
  ...(errorCode ? { details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode }] } : {}) } } });

export class FakeGoogle {
  readonly tokenHits: Hit[] = [];
  readonly sendHits: Hit[] = [];
  onToken: Responder = () => tokenReply();
  onSend: Responder = () => sentReply();
  private readonly hosts = new Map<number, string>();
  private server!: Server;
  private readonly realConnect = tls.connect;

  async start(): Promise<void> {
    this.server = createServer((request, response) => { void this.answer(request, response); });
    await new Promise<void>((resolve) => { this.server.listen(0, '127.0.0.1', resolve); });
    const port = (this.server.address() as AddressInfo).port;
    tls.connect = (...args: unknown[]): Socket => {
      const options = args.find((value) => typeof value === 'object' && value !== null) as { host?: string; servername?: string };
      const socket = connect(port, '127.0.0.1');
      socket.once('connect', () => { this.hosts.set(socket.localPort!, options.servername || options.host || 'unknown'); socket.emit('secureConnect'); });
      return socket;
    };
  }
  reset(): void { this.tokenHits.splice(0); this.sendHits.splice(0); this.onToken = () => tokenReply(); this.onSend = () => sentReply(); }
  async stop(): Promise<void> {
    tls.connect = this.realConnect;
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => { this.server.close(() => resolve()); });
  }
  private async answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const hit: Hit = { host: this.hosts.get(request.socket.remotePort!) ?? 'unknown', method: request.method!, path: request.url!, headers: request.headers, body: Buffer.concat(chunks).toString('utf8') };
    const isToken = hit.path === '/token';
    const hits = isToken ? this.tokenHits : this.sendHits;
    hits.push(hit);
    const reply = (isToken ? this.onToken : this.onSend)(hit, hits.length - 1);
    if (reply === 'hang') return;
    if (reply === 'reset') { request.socket.destroy(); return; }
    response.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
    response.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {}));
  }
}

const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const publicKey = pair.publicKey;
export const privatePem = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
/** The shape of a downloaded service-account file, with a key made for this test run. */
export const account = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'service_account', project_id: 'synthetic-project', private_key_id: 'synthetic-key-id', private_key: privatePem,
  client_email: 'relay@synthetic-project.example', token_uri: 'https://oauth2.googleapis.com/token', ...over });

/** Writes the file and sets the three push settings. Returns a function that undoes both. */
export const configurePush = (contents: unknown = account()): (() => void) => {
  const saved = { ...process.env };
  const dir = mkdtempSync(join(tmpdir(), 'k3-fcm-'));
  const file = join(dir, 'synthetic-account.json');
  writeFileSync(file, typeof contents === 'string' ? contents : JSON.stringify(contents));
  process.env.K3NCRYPT_FCM_ENABLED = 'true';
  process.env.K3NCRYPT_FCM_SERVICE_ACCOUNT_PATH = file;
  process.env.K3NCRYPT_FCM_PROJECT_ID = 'synthetic-project';
  return () => { process.env = saved; rmSync(dir, { recursive: true, force: true }); };
};
