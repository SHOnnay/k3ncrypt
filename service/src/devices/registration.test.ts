import { webcrypto } from 'crypto';
import { BrowserSecureStorage } from '../storage/secureVault';
import { MemoryVaultPersistence } from '../storage/persistence';
import { loadAccountBinding } from '../identity/accountBinding';
import makeRequest from '../api/client';
import { createDeviceEntry } from './deviceIdentity';
import { createDeviceList } from './deviceList';
import { SecureStorageDeviceLifecyclePersistence } from './runtime';
import { ensureDeviceRegistered } from './registration';

jest.mock('../api/client', () => ({ __esModule: true, default: jest.fn() }));
Object.defineProperty(globalThis, 'window', { configurable: true, value: { btoa: globalThis.btoa, atob: globalThis.atob } });
if (!globalThis.crypto) Object.defineProperty(globalThis, 'crypto', { value: webcrypto });

const IDENTITY = 'K3 ABC DEF';
const refusal = (status: number) => Object.assign(new Error('refused'), { status });
type Body = Record<string, string> & { epoch: number };

/** Answers exactly like the live relay: a known device id is refused, and a proof needs the right account and epoch 1. */
class Relay {
    readonly accounts = new Map<string, string>(); readonly calls: string[] = [];
    failNext?: 'refuse' | 'lose-answer' | 'offline'; status = 429;
    constructor() {
        jest.mocked(makeRequest).mockImplementation(async (url: string, { body }: { body?: unknown }) => {
            await new Promise((resolve) => setTimeout(resolve, 1));
            const request = body as Body; this.calls.push(url);
            if (url === 'device-trust/proof') {
                if (this.accounts.get(request.deviceId) !== request.accountIdentityReference || request.epoch !== 1) throw refusal(403);
                return { operation: request.operation, nonce: request.nonce, expiresAt: Date.now() + 30_000 };
            }
            const fail = this.failNext; this.failNext = undefined;
            if (fail === 'refuse') throw refusal(this.status);
            if (fail === 'offline') throw new TypeError('Failed to fetch');
            if (this.accounts.has(request.deviceId)) throw refusal(403);
            const account = `account-${crypto.randomUUID()}`; this.accounts.set(request.deviceId, account);
            if (fail === 'lose-answer') throw new TypeError('Failed to fetch');
            return { accountIdentityReference: account, deviceId: request.deviceId, deviceIdentityReference: request.deviceIdentityReference, trustEpoch: 1 };
        });
    }
}

const persistence = () => new MemoryVaultPersistence();
const open = async (disk: MemoryVaultPersistence, first = false) => {
    const vault = new BrowserSecureStorage(disk);
    if (first) await vault.initializeWithPassphrase('test-only-long-passphrase'); else await vault.unlock('test-only-long-passphrase');
    return vault;
};
const register = (vault: BrowserSecureStorage) => ensureDeviceRegistered(vault, new SecureStorageDeviceLifecyclePersistence(vault), IDENTITY,
    { signControlEvent: async () => 'signed' }, async () => 'k'.repeat(43));
const epochOf = async (vault: BrowserSecureStorage, scope: string) => (await new SecureStorageDeviceLifecyclePersistence(vault).read(scope))?.list.epoch;
const ownList = (scope: string, deviceId: string, epoch: number) => createDeviceList({ version: 1, identityReference: scope, epoch, previousCommitment: null,
    devices: [createDeviceEntry({ deviceId, publicIdentityReference: IDENTITY, algorithm: 'Olm-Curve25519+Ed25519', state: 'active', createdAt: 1 })] });
/** What the released web client leaves behind: a local account name, and after one more start a device list at epoch 0. */
const stick = async (vault: BrowserSecureStorage, scope?: string) => {
    const binding = await loadAccountBinding(vault, IDENTITY);
    const value = { ...binding, userScope: scope ?? binding.userScope };
    await vault.write('device-account-binding', 'local', new TextEncoder().encode(JSON.stringify(value)).buffer as ArrayBuffer);
    await new SecureStorageDeviceLifecyclePersistence(vault).initialize(value.userScope, ownList(value.userScope, value.deviceId, 0));
    return value;
};

describe('device registration', () => {
    let relay: Relay; let disk: MemoryVaultPersistence; let vault: BrowserSecureStorage;
    beforeEach(async () => { relay = new Relay(); disk = persistence(); vault = await open(disk, true); });

    it.each([429, 503, 403])('a %s refusal, then success, registers the same device once', async (status) => {
        relay.failNext = 'refuse'; relay.status = status;
        await expect(register(vault)).rejects.toMatchObject({ status });
        const saved = await loadAccountBinding(vault, IDENTITY);
        const binding = await register(vault);
        expect(binding.deviceId).toBe(saved.deviceId); expect([...relay.accounts]).toEqual([[saved.deviceId, binding.userScope]]);
        expect(await epochOf(vault, binding.userScope)).toBe(1);
    });

    it('a reload after a refusal retries the same device', async () => {
        relay.failNext = 'offline'; await expect(register(vault)).rejects.toThrow('Failed to fetch');
        const { deviceId } = await loadAccountBinding(vault, IDENTITY);
        const reloaded = await open(disk); const binding = await register(reloaded);
        expect(binding.deviceId).toBe(deviceId); expect(relay.accounts.size).toBe(1);
        expect(await loadAccountBinding(await open(disk), IDENTITY)).toEqual(binding);
    });

    it.each(['with', 'without'])('two tabs register once %s Web Locks', async (mode) => {
        const real = Object.getOwnPropertyDescriptor(globalThis, 'navigator'); let tail: Promise<unknown> = Promise.resolve(); const names: string[] = [];
        const request = (name: string, operation: () => Promise<unknown>) => { names.push(name); const run = tail.then(operation); tail = run.catch(() => undefined); return run; };
        Object.defineProperty(globalThis, 'navigator', { configurable: true, value: mode === 'with' ? { locks: { request } } : {} });
        try {
            const other = await open(disk);
            const [one, two] = await Promise.all([register(vault), register(other)]);
            expect(one).toEqual(two); expect(relay.accounts.size).toBe(1);
            expect(relay.calls.filter((url) => url === 'device-trust/bootstrap')).toHaveLength(1);
            expect(new Set(names).size).toBe(mode === 'with' ? 1 : 0);
        } finally { if (real) Object.defineProperty(globalThis, 'navigator', real); else delete (globalThis as { navigator?: unknown }).navigator; }
    });

    it('a stuck browser whose account was never created heals with its saved device id', async () => {
        const stuck = await stick(vault); const binding = await register(vault);
        expect(binding.deviceId).toBe(stuck.deviceId); expect(binding.userScope).toBe(relay.accounts.get(stuck.deviceId));
        expect(await epochOf(vault, binding.userScope)).toBe(1); relay.calls.length = 0;
        await register(await open(disk)); expect(relay.calls).toEqual([]);
    });

    it('a lost answer is a plain error every time, and nothing saved changes', async () => {
        relay.failNext = 'lose-answer'; await expect(register(vault)).rejects.toThrow('Failed to fetch');
        const saved = await loadAccountBinding(vault, IDENTITY);
        for (let i = 0; i < 2; i += 1) await expect(register(vault)).rejects.toMatchObject({ name: 'DeviceRegistrationUnconfirmedError', message: expect.stringContaining('still saved') });
        expect(await loadAccountBinding(vault, IDENTITY)).toEqual(saved); expect(relay.accounts.size).toBe(1); expect(await epochOf(vault, saved.userScope)).toBeUndefined();
    });

    it.each(['no list yet', 'a list at epoch 0'])('a crash after the answer was saved is settled by a proof: %s', async (state) => {
        const { deviceId } = await loadAccountBinding(vault, IDENTITY); const scope = 'account-from-relay'; relay.accounts.set(deviceId, scope);
        if (state === 'a list at epoch 0') await stick(vault, scope);
        else await vault.write('device-account-binding', 'local', new TextEncoder().encode(JSON.stringify({ version: 1, userScope: scope, deviceId, identityReference: IDENTITY })).buffer as ArrayBuffer);
        expect((await register(vault)).userScope).toBe(scope); expect(relay.calls).toEqual(['device-trust/proof']); expect(await epochOf(vault, scope)).toBe(1);
    });

    it('does not sign up while the proof question is unanswered', async () => {
        await stick(vault); jest.mocked(makeRequest).mockImplementationOnce(async () => { throw new TypeError('Failed to fetch'); });
        await expect(register(vault)).rejects.toThrow('Failed to fetch'); expect(relay.calls).toEqual([]);
    });

    it('a healthy browser asks the relay nothing', async () => {
        await register(vault); relay.calls.length = 0;
        await register(vault); await register(await open(disk)); expect(relay.calls).toEqual([]);
    });

    it.each(['recovery-1', 'K3 LEGACY'])('leaves the scope %s alone', async (scope) => {
        const before = await stick(vault, scope);
        expect(await register(vault)).toEqual(before); expect(relay.calls).toEqual([]); expect(await epochOf(vault, scope)).toBe(0);
    });

    it('refuses an answer for another device or without a relay epoch', async () => {
        jest.mocked(makeRequest).mockImplementationOnce(async (_url, { body }) => ({ accountIdentityReference: 'account-x', deviceId: (body as Body).deviceId, deviceIdentityReference: IDENTITY, trustEpoch: 0 }));
        await expect(register(vault)).rejects.toThrow('rejected'); expect((await loadAccountBinding(vault, IDENTITY)).userScope).not.toBe('account-x');
    });
});
