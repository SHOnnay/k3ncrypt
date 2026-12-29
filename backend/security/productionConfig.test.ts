import { validateProductionConfig } from './productionConfig';
import { randomBytes } from 'crypto';

describe('production safety validation', () => {
  const base = { NODE_ENV: 'production', MONGO_URI: 'mongodb://shared', MONGO_DB_NAME: 'k3ncrypt', CHAT_LINK_DOMAIN: 'https://chat.k3ncrypt-beta.app', K3NCRYPT_ALLOWED_ORIGINS: 'https://chat.k3ncrypt-beta.app', K3NCRYPT_TRUST_PROXY: 'true', K3NCRYPT_DEVICE_TRUST_PROOF_SECRET: randomBytes(32).toString('hex') , K3NCRYPT_DURABLE_ROUTING: 'true' };

  // P1-3 / M3b: a missing durable-routing flag must not silently fall back to client-chosen mailboxes.
  it('refuses to start without an explicit durable routing setting', () => {
    const { K3NCRYPT_DURABLE_ROUTING: _omitted, ...missing } = base;
    expect(() => validateProductionConfig(missing)).toThrow('durable routing');
    expect(() => validateProductionConfig({ ...base, K3NCRYPT_DURABLE_ROUTING: 'yes' })).toThrow('durable routing');
    expect(() => validateProductionConfig({ ...base, K3NCRYPT_DURABLE_ROUTING: 'true' })).not.toThrow();
    // Explicit false stays allowed: the maintenance cutover bridge deploys with it.
    expect(() => validateProductionConfig({ ...base, K3NCRYPT_DURABLE_ROUTING: 'false' })).not.toThrow();
  });

  it('refuses to start with an unusable signup limit', () => {
    expect(() => validateProductionConfig({ ...base, K3NCRYPT_SIGNUP_ADDRESS_PER_DAY: 'many' })).toThrow('K3NCRYPT_SIGNUP_ADDRESS_PER_DAY');
    expect(() => validateProductionConfig({ ...base, K3NCRYPT_SIGNUP_ADDRESS_PER_DAY: '24' })).not.toThrow();
  });

  it('rejects volatile or unreviewed multi-instance production', () => {
    expect(() => validateProductionConfig({ NODE_ENV: 'production' })).toThrow('shared persistent storage');
    expect(() => validateProductionConfig({ ...base, K3NCRYPT_INSTANCE_COUNT: '2' })).toThrow('Socket.IO adapter');
  });

  it('rejects debug logging in production and permits explicit single-instance mode', () => {
    expect(() => validateProductionConfig({ ...base, CHATE2EE_ENABLE_DEBUG_LOGS: 'true' })).toThrow('Debug logging');
    expect(() => validateProductionConfig({ ...base, K3NCRYPT_INSTANCE_COUNT: '1' })).not.toThrow();
    expect(() => validateProductionConfig({ ...base, CHAT_LINK_DOMAIN: 'not-a-domain' })).toThrow('domain is invalid');
    expect(() => validateProductionConfig({ ...base, CHAT_LINK_DOMAIN: 'http://chat.k3ncrypt-beta.app' })).toThrow('domain is invalid');
    expect(() => validateProductionConfig({ ...base, CHAT_LINK_DOMAIN: 'https://chat.example.com' })).toThrow('domain is invalid');
    expect(() => validateProductionConfig({ ...base, K3NCRYPT_ALLOWED_ORIGINS: 'http://chat.k3ncrypt-beta.app' })).toThrow('allowed origin is invalid');
    expect(() => validateProductionConfig({ ...base, K3NCRYPT_ALLOWED_ORIGINS: 'https://chat.example.com' })).toThrow('allowed origin is invalid');
    expect(() => validateProductionConfig({ ...base, K3NCRYPT_DEVICE_TRUST_PROOF_SECRET: '<generate-a-random-secret>' })).toThrow('generated device trust proof secret');
    expect(() => validateProductionConfig({ ...base, K3NCRYPT_TRUST_PROXY: 'false' })).toThrow('trusted proxy');
  });

  describe('K3-209 D files cluster', () => {
    const files = { K3NCRYPT_FILES_MONGO_URI: 'mongodb+srv://files-user:pass-not-shown@files.k3ncrypt-beta.app', K3NCRYPT_FILES_MONGO_DB_NAME: 'k3n_files' };
    const check = (extra: Record<string, string>) => () => validateProductionConfig({ ...base, ...extra });
    it('needs nothing while unset, and accepts the full set in both modes', () => {
      for (const extra of [{}, { K3NCRYPT_FILES_STORE: 'main', K3NCRYPT_FILES_RETENTION_CHOICE: 'off' }, files, { ...files, K3NCRYPT_FILES_STORE: 'main' }, { ...files, K3NCRYPT_FILES_STORE: 'split', K3NCRYPT_FILES_RETENTION_CHOICE: 'on' }]) expect(check(extra)).not.toThrow();
    });
    it('split needs both files values', () => {
      expect(check({ K3NCRYPT_FILES_STORE: 'split' })).toThrow('files database');
      expect(check({ K3NCRYPT_FILES_STORE: 'split', K3NCRYPT_FILES_MONGO_URI: files.K3NCRYPT_FILES_MONGO_URI })).toThrow('files database');
      expect(check({ K3NCRYPT_FILES_STORE: 'split', K3NCRYPT_FILES_MONGO_DB_NAME: 'k3n_files' })).toThrow('files database');
    });
    it('half a files database is refused also in main mode, where it would hide files already stored there', () => {
      expect(check({ K3NCRYPT_FILES_MONGO_URI: files.K3NCRYPT_FILES_MONGO_URI })).toThrow('files database');
      expect(check({ K3NCRYPT_FILES_MONGO_DB_NAME: 'k3n_files' })).toThrow('files database');
    });
    it('the files database is a mongodb+srv cluster with its own database name; the message shows no value', () => {
      const refusal = (extra: Record<string, string>) => { try { check(extra)(); } catch (e) { return (e as Error).message; } return ''; };
      const plain = refusal({ ...files, K3NCRYPT_FILES_STORE: 'split', K3NCRYPT_FILES_MONGO_URI: 'mongodb://files-user:pass-not-shown@host' });
      expect(plain).toContain('mongodb+srv'); expect(plain).not.toMatch(/pass-not-shown|files-user/);
      expect(refusal({ ...files, K3NCRYPT_FILES_STORE: 'split', K3NCRYPT_FILES_MONGO_DB_NAME: base.MONGO_DB_NAME })).toContain('differ');
    });
    const refusal = (uri: string, extra: Record<string, string> = {}) => { try { check({ ...files, ...extra, K3NCRYPT_FILES_MONGO_URI: uri })(); } catch (e) { return (e as Error).message; } return ''; };
    it.each(['mongodb+srv://', 'mongodb+srv://files-user:pass%zz-not-shown@files.k3ncrypt-beta.app', 'mongodb+srv://files-user:pass-not-shown@files.k3ncrypt-beta.app:27017', 'mongodb+srv://files-user:pass-not-shown@files.k3ncrypt-beta.app/?noSuchOption=1', 'mongodb+srv://files-user:p@ss/not-shown@files.k3ncrypt-beta.app'])('a URI the driver cannot use is refused at startup with a fixed message: %s', uri => {
      expect(refusal(uri)).toBe('Production files database URI is invalid.');
    });
    it.each(['tls=false', 'ssl=false', 'tlsInsecure=true', 'tlsAllowInvalidCertificates=true', 'tlsAllowInvalidHostnames=true'])('TLS cannot be turned off or weakened: %s', option => {
      expect(refusal(`${files.K3NCRYPT_FILES_MONGO_URI}/?${option}`)).toBe('Production files database must use verified TLS.');
    });
    it.each(['<password>', '%3Cpassword%3E', '<db_password>', '%3cnot-shown%3e'])('a password still in angle brackets is refused: %s', password => {
      expect(refusal(`mongodb+srv://files-user:${password}@files.k3ncrypt-beta.app`)).toBe('Production files database URI is invalid.');
    });
    it('a generated password that only contains a bracket is fine', () => { expect(refusal('mongodb+srv://files-user:a%3Cb%3E@files.k3ncrypt-beta.app')).toBe(''); });
    it('other options stay allowed', () => { expect(refusal(`${files.K3NCRYPT_FILES_MONGO_URI}/?retryWrites=true&w=majority&appName=files`)).toBe(''); });
    it.each(['mongodb+srv://main-user:other@FILES.k3ncrypt-beta.app/x?w=majority', 'mongodb://main-user:o@ther@a.k3ncrypt-beta.app:27017,files.k3ncrypt-beta.app:27017'])('the main cluster itself is refused', main => {
      expect(refusal(files.K3NCRYPT_FILES_MONGO_URI, { MONGO_URI: main })).toBe('Production files database must be a different cluster from the main database.');
    });
    it('a misspelled switch is refused instead of silently meaning its default', () => {
      expect(check({ ...files, K3NCRYPT_FILES_STORE: 'Split' })).toThrow('K3NCRYPT_FILES_STORE');
      expect(check({ ...files, K3NCRYPT_FILES_RETENTION_CHOICE: 'true' })).toThrow('K3NCRYPT_FILES_RETENTION_CHOICE');
    });
  });
});
