import { signupLimits } from './signupLimit';
import { createFilesClient } from '../db/filesClient';

export const validateProductionConfig = (env: NodeJS.ProcessEnv = process.env): void => {
  if (env.NODE_ENV !== 'production') return;
  if (!env.MONGO_URI || !env.MONGO_DB_NAME) {
    throw new Error('Production requires shared persistent storage for modern delivery.');
  }
  if (!env.K3NCRYPT_ALLOWED_ORIGINS) throw new Error('Production requires explicit allowed origins.');
  for (const value of env.K3NCRYPT_ALLOWED_ORIGINS.split(',')) {
    try { const origin = new URL(value.trim()); if (origin.protocol !== 'https:' || origin.pathname !== '/' || origin.search || origin.hash) throw new Error('invalid'); }
    catch { throw new Error('Production allowed origin is invalid.'); }
    const origin = new URL(value.trim());
    if (isPlaceholderHost(origin.hostname)) throw new Error('Production allowed origin is invalid.');
  }
  if (env.K3NCRYPT_TRUST_PROXY !== 'true') throw new Error('Production requires explicit trusted proxy configuration.');
  // P1-3: without durable routing the relay accepts client-chosen mailboxes. Require an explicit
  // choice; 'false' is reserved for the documented maintenance cutover bridge.
  if (env.K3NCRYPT_DURABLE_ROUTING !== 'true' && env.K3NCRYPT_DURABLE_ROUTING !== 'false') throw new Error('Production requires an explicit durable routing setting (true).');
  const instances = Number(env.K3NCRYPT_INSTANCE_COUNT || '1');
  if (!Number.isInteger(instances) || instances < 1) throw new Error('Production instance count is invalid.');
  if (instances > 1) throw new Error('Multiple production instances are unsupported until a reviewed Socket.IO adapter is configured.');
  if (env.CHATE2EE_ENABLE_DEBUG_LOGS === 'true') throw new Error('Debug logging must be disabled in production.');
  if (!env.CHAT_LINK_DOMAIN) throw new Error('Production requires an explicit chat link domain.');
  signupLimits(env); // Throws on an unusable value, so a typo cannot open or close signup unnoticed.
  const proofSecret = env.K3NCRYPT_DEVICE_TRUST_PROOF_SECRET?.trim() ?? '';
  if (proofSecret.length < 32 || isPlaceholderSecret(proofSecret)) throw new Error('Production requires a generated device trust proof secret.');
  try {
    const origin = new URL(env.CHAT_LINK_DOMAIN);
    if (origin.protocol !== 'https:' || origin.pathname !== '/' || origin.search || origin.hash || isPlaceholderHost(origin.hostname)) throw new Error('invalid');
  } catch {
    throw new Error('Production chat link domain is invalid.');
  }
  validateFilesConfig(env);
};

/** K3-209 D: the optional files cluster. Nothing to check while every variable is unset. Messages never show a value. */
const validateFilesConfig = (env: NodeJS.ProcessEnv): void => {
  if (env.K3NCRYPT_FILES_STORE && !['main', 'split'].includes(env.K3NCRYPT_FILES_STORE)) throw new Error('K3NCRYPT_FILES_STORE must be main or split.');
  if (env.K3NCRYPT_FILES_RETENTION_CHOICE && !['off', 'on'].includes(env.K3NCRYPT_FILES_RETENTION_CHOICE)) throw new Error('K3NCRYPT_FILES_RETENTION_CHOICE must be off or on.');
  const uri = env.K3NCRYPT_FILES_MONGO_URI, name = env.K3NCRYPT_FILES_MONGO_DB_NAME;
  if (!uri && !name && env.K3NCRYPT_FILES_STORE !== 'split') return;
  if (!uri || !name) throw new Error('Production files database needs both its URI and its name.');
  if (!uri.startsWith('mongodb+srv://')) throw new Error('Production files database must use a mongodb+srv URI.');
  // The driver's own errors can quote the URI, so only fixed messages leave this function.
  let options: ReturnType<typeof createFilesClient>['options'];
  try { options = createFilesClient(uri).options; } catch { throw new Error('Production files database URI is invalid.'); }
  // A password still in angle brackets is the placeholder of the copied URI (the driver has decoded it already).
  if (/^<.*>$/.test(options.credentials?.password ?? '')) throw new Error('Production files database URI is invalid.');
  // An SRV name has at least three labels; fewer usually means an unescaped '@' or '/' in the password.
  if ((options.srvHost ?? '').split('.').length < 3) throw new Error('Production files database URI is invalid.');
  if (options.tls !== true || options.rejectUnauthorized === false || options.checkServerIdentity !== undefined) throw new Error('Production files database must use verified TLS.');
  if (mongoHosts(env.MONGO_URI ?? '').includes(options.srvHost!.toLowerCase())) throw new Error('Production files database must be a different cluster from the main database.');
  if (name === env.MONGO_DB_NAME) throw new Error('Production files database name must differ from the main database name.');
};

/** Host names of a MongoDB URI, without credentials and ports. */
const mongoHosts = (uri: string): string[] => {
  const authority = uri.replace(/^[^:]+:\/\//, '').split(/[/?]/)[0];
  return authority.slice(authority.lastIndexOf('@') + 1).split(',').map((host) => host.replace(/:\d+$/, '').toLowerCase());
};

const isPlaceholderHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return host === 'localhost' || host === 'example.com' || host.endsWith('.example.com') ||
    host.endsWith('.example') || host.endsWith('.test') || host.endsWith('.invalid') ||
    host === '10.0.2.2' || host === '127.0.0.1';
};

const isPlaceholderSecret = (secret: string): boolean =>
  /^<[^>]+>$/.test(secret) || /^(?:change[-_ ]?me|replace[-_ ]?me|your[-_ ]|development[-_ ]|test[-_ ])/i.test(secret);
