/**
 * K3-308 N+1 (ADR 0010, Amendments A and B (a)): the writers, end to end with real Olm (the repository's WASM build),
 * two conversations and a small in-memory relay with the real mailbox rules: ordered, stops at a retryable delivery,
 * drops a terminally refused one and tells the sender.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { webcrypto } from 'crypto';
import type { EncryptedEnvelope, InboundTransportDecision, SecureRecordUpdate, SecureStorage, TransportManager } from '../core/contracts';
import type { VodozemacAccountHandle } from '../identity/vodozemacIdentity';
import { fingerprintVodozemacIdentity } from '../identity/vodozemacIdentity';
import type { VodozemacPublicBundle } from '../identity/vodozemacBundle';
import type { VodozemacBindings } from './vodozemacRuntime';
import { DeviceProofClient } from '../devices/deviceProofClient';
import { claimVodozemacOneTimeKey, fetchVodozemacBundle, publishVodozemacBundle, renewVodozemacBundle } from '../api/prekeys';
import { ModernConversation, UNDECRYPTABLE_NOTICE, type ResendableMessage, type SessionRepairNotice } from './modernConversation';
import { SESSION_REPAIR_RECORD, isPreKeyWire, parseRepairState, sessionRepairRollout } from './sessionRepair';
import { SESSION_REPAIR_AUTH_FEATURE } from './sessionStartGuard';

jest.mock('../api/prekeys', () => ({
    publishVodozemacBundle: jest.fn(), fetchVodozemacBundle: jest.fn(), claimVodozemacOneTimeKey: jest.fn(), renewVodozemacBundle: jest.fn(),
    fetchAuthenticatedRoutingIdentity: jest.fn(), replenishAuthenticatedPrekeys: jest.fn(),
}));
jest.mock('../devices/bootstrap', () => ({
    bootstrapFirstDevice: jest.fn(async (_signer: unknown, input: { deviceId: string; deviceIdentityReference: string }) => ({
        accountIdentityReference: 'account-test', deviceId: input.deviceId, deviceIdentityReference: input.deviceIdentityReference, trustEpoch: 1,
    })),
}));
Object.assign(globalThis, { window: { btoa: (value: string) => Buffer.from(value, 'binary').toString('base64'), atob: (value: string) => Buffer.from(value, 'base64').toString('binary') } });
if (!globalThis.crypto) Object.defineProperty(globalThis, 'crypto', { value: webcrypto });

interface RawAccount {
    identityKeys(): string; signControlEvent(payload: Uint8Array): string; oneTimeKeys(): string; fallbackKey(): string;
    generateOneTimeKeys(count: number): void; generateFallbackKey(): void; markKeysAsPublished(): void; saveAccount(key: Uint8Array): string;
    createOutboundSession(identity: string, key: string): never; createInboundSession(identity: string, message: string): never; free(): void;
}
/** The generated module is ESM for browsers; load the same file and the same WASM bytes in node. */
const olm = ((): { account: { createAccount(): RawAccount; loadAccount(pickle: string, key: Uint8Array): RawAccount }; session: { loadSession(bytes: Uint8Array): never } } => {
    const pkg = resolve(__dirname, '../../../crypto-wasm/pkg');
    const source = readFileSync(resolve(pkg, 'k3ncrypt_vodozemac.js'), 'utf8')
        .replace(/^export class /gm, 'class ').replace(/^export \{.*$/gm, '').replace(/import\.meta\.url/g, '""');
    // eslint-disable-next-line no-new-func -- the repository's own generated file, in this test's realm (vm would use another one)
    const module = new Function(`${source}\nreturn { initSync, account: K3ncryptAccount, session: K3ncryptSession };`)();
    module.initSync({ module: readFileSync(resolve(pkg, 'k3ncrypt_vodozemac_bg.wasm')) });
    return module;
})();
const standard = (value: string) => value.replace(/-/g, '+').replace(/_/g, '/');
const wrap = (account: RawAccount): VodozemacAccountHandle => ({
    identityKeys: () => account.identityKeys(), signControlEvent: (payload: Uint8Array) => account.signControlEvent(payload),
    availableOneTimeKeys: () => JSON.parse(account.oneTimeKeys()),
    fallbackKey: () => { try { return account.fallbackKey(); } catch { return undefined; } },
    generateOneTimeKeys: (count: number) => account.generateOneTimeKeys(count), generateFallbackKey: () => account.generateFallbackKey(),
    markKeysAsPublished: () => account.markKeysAsPublished(), saveAccount: (key: Uint8Array) => account.saveAccount(key),
    createOutboundSession: (identity: string, key: string) => account.createOutboundSession(standard(identity), standard(key)),
    createInboundSession: (identity: string, message: string) => account.createInboundSession(standard(identity), message),
    free: () => account.free(),
}) as unknown as VodozemacAccountHandle;
const loader = async (): Promise<VodozemacBindings> => ({ protocolVersion: 1,
    accountFactory: { createAccount: () => wrap(olm.account.createAccount()), loadAccount: (pickle: string, key: Uint8Array) => wrap(olm.account.loadAccount(pickle, key)) },
    sessionFactory: { loadSession: (bytes: Uint8Array) => olm.session.loadSession(bytes) } });

const room = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const addresses = { alice: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', bob: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' } as const;
type Name = keyof typeof addresses;
const other = (name: Name): Name => name === 'alice' ? 'bob' : 'alice';
const capability = Buffer.alloc(32, 9).toString('base64url');
const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
const NEW = ['join-introduction-v1', 'room-message-v1', SESSION_REPAIR_AUTH_FEATURE];
const OLD = ['join-introduction-v1', 'room-message-v1'];

class Vault implements SecureStorage {
    values = new Map<string, ArrayBuffer>();
    beforeCommit?: (updates: readonly SecureRecordUpdate[]) => void;
    async compareAndSwapRecords(updates: readonly SecureRecordUpdate[]): Promise<boolean> {
        const same = (left?: ArrayBuffer, right?: ArrayBuffer) => left === undefined || right === undefined ? left === right : Buffer.from(left).equals(Buffer.from(right));
        if (updates.some((item) => !same(this.values.get(`${item.recordType}:${item.recordId}`), item.expected))) return false;
        this.beforeCommit?.(updates);
        for (const item of updates) this.values.set(`${item.recordType}:${item.recordId}`, item.next.slice(0));
        return true;
    }
    async initializeWithPassphrase() {} async unlock() {} lock() {} async changeUnlockSecret() {} isLocked() { return false; }
    async read(type: string, id: string) { return this.values.get(`${type}:${id}`)?.slice(0); }
    async write(type: string, id: string, value: ArrayBuffer) { this.values.set(`${type}:${id}`, value.slice(0)); }
    async delete(type: string, id: string) { this.values.delete(`${type}:${id}`); }
    async listRecordIds(type: string) { return { recordIds: [...this.values.keys()].filter((id) => id.startsWith(`${type}:`)).map((id) => id.slice(type.length + 1)), truncated: false }; }
    async withVodozemacPickleKey<T>(operation: (key: Uint8Array) => Promise<T>) { return operation(new Uint8Array(32)); }
    async json<T>(type: string, id = room): Promise<T | undefined> { const bytes = await this.read(type, id); return bytes && JSON.parse(new TextDecoder().decode(bytes)) as T; }
    snapshot() { return new Map([...this.values].map(([id, value]) => [id, value.slice(0)])); }
}

type Signed = { canonicalUnsignedJson: string; signature: string };
type Stored = { id: string; envelope: EncryptedEnvelope };
type Client = { handler?: (message: never) => Promise<boolean | InboundTransportDecision>; status?: (id: string, status: 'accepted' | 'rejected') => void;
    asked?: (request?: unknown) => void; online: boolean; features: string[]; waiters: Set<() => void> };
class Relay {
    readonly clients: Record<Name, Client> = { alice: this.fresh(), bob: this.fresh() };
    readonly mailbox: Record<Name, Stored[]> = { alice: [], bob: [] };
    readonly submitted: Array<{ from: Name; envelope: EncryptedEnvelope }> = [];
    readonly requests: Array<{ from: Name; request?: Signed; forwarded: boolean }> = [];
    forwarding = true;
    holdRequests = false;
    loseReceipts = false;
    private readonly held: Array<() => void> = [];
    private sequence = 0;
    private pumping: Record<Name, boolean> = { alice: false, bob: false };
    private fresh(): Client { return { online: false, features: [], waiters: new Set() }; }

    transport(name: Name, features: string[]): TransportManager {
        const client: Client = this.fresh();
        const peer = () => this.clients[other(name)];
        client.features = features;
        const transport = {
            start: async () => undefined,
            stop: async () => { client.online = false; },
            join: async () => { this.clients[name] = client; client.online = true; for (const waiter of [...peer().waiters]) waiter(); },
            setEnvelopeHandler: (handler: Client['handler']) => { client.handler = handler; },
            setDeliveryStatusHandler: (handler: Client['status']) => { client.status = handler; },
            sendEnvelope: async (_channel: unknown, envelope: EncryptedEnvelope) => {
                if (!client.online) throw new Error('offline');
                const id = `relay-${this.sequence += 1}`;
                this.submitted.push({ from: name, envelope });
                this.mailbox[other(name)].push({ id, envelope });
                return { id };
            },
            // The relay shows the hint only to a client that advertises it itself.
            peerSupportsFeature: (feature: string) => client.online && peer().online && peer().features.includes(feature) &&
                (feature !== SESSION_REPAIR_AUTH_FEATURE || features.includes(feature)),
            waitForPeerJoin: () => {
                let finish: (joined: boolean) => void = () => undefined;
                const promise = new Promise<boolean>((done) => { finish = done; });
                const waiter = () => { client.waiters.delete(waiter); finish(true); };
                client.waiters.add(waiter);
                return { promise, cancel: () => { client.waiters.delete(waiter); finish(false); } };
            },
            requestSessionRepair: async (_timeout: unknown, request?: Signed) => {
                const forwarded = this.forwarding && peer().online;
                this.requests.push({ from: name, request, forwarded });
                if (forwarded) { const deliver = () => peer().asked?.(request); if (this.holdRequests) this.held.push(deliver); else deliver(); }
                return forwarded;
            },
            onSessionRepairRequested: (handler: Client['asked']) => { client.asked = handler; },
            activeTransport: () => transport,
        };
        return transport as unknown as TransportManager;
    }
    releaseRequests(): void { this.holdRequests = false; this.held.splice(0).forEach((deliver) => deliver()); }

    /** One pass over a mailbox: in order, stopping at a retryable delivery. */
    private async pass(name: Name): Promise<void> {
        const client = this.clients[name];
        if (this.pumping[name]) return;
        this.pumping[name] = true;
        try {
            while (client.online && client.handler && this.mailbox[name].length > 0) {
                const [head] = this.mailbox[name];
                const decision = await client.handler({ conversationId: room, channel: 'message', envelope: head.envelope, senderRoutingId: addresses[other(name)], messageId: head.id } as never);
                const outcome = typeof decision === 'boolean' ? decision ? 'accepted' : 'retryable' : decision.outcome;
                if (outcome === 'retryable') return;
                this.mailbox[name].shift();
                if (!this.loseReceipts) this.clients[other(name)].status?.(head.id, outcome === 'accepted' ? 'accepted' : 'rejected');
            }
        } finally { this.pumping[name] = false; }
    }
    /** Runs until nothing has moved for a while. */
    async settle(): Promise<void> {
        let still = 0;
        for (let n = 0; n < 2000 && still < 60; n += 1) {
            const before = `${this.submitted.length}/${this.requests.length}/${this.mailbox.alice.length}/${this.mailbox.bob.length}`;
            await this.pass('alice'); await this.pass('bob');
            await new Promise((done) => setTimeout(done, 5));
            still = before === `${this.submitted.length}/${this.requests.length}/${this.mailbox.alice.length}/${this.mailbox.bob.length}` ? still + 1 : 0;
        }
    }
}

let offset = 0;
const realNow = Date.now.bind(Date);
const published = new Map<string, VodozemacPublicBundle>();
const open: ModernConversation[] = [];

class Person {
    vault = new Vault();
    readonly received: string[] = [];
    readonly notes: string[] = [];
    readonly notices: Array<SessionRepairNotice | undefined> = [];
    readonly states = new Map<string, string>();
    readonly sent: ResendableMessage[] = [];
    dropped = 0;
    chat!: ModernConversation;
    constructor(readonly relay: Relay, readonly name: Name, public features = NEW) {}

    async open(remote?: { address: string; commitment: string }): Promise<string> {
        const chat = new ModernConversation(this.vault, loader, this.relay.transport(this.name, this.features));
        open.push(chat);
        this.chat = chat;
        chat.onSessionRepaired((note) => this.notes.push(note));
        chat.onSessionRepairNotice((notice) => this.notices.push(notice));
        chat.onDeliveryUpdate((id, state) => this.states.set(id, state));
        chat.setResendSource({ history: async () => this.sent, onDropped: () => { this.dropped += 1; } });
        jest.mocked(publishVodozemacBundle).mockImplementationOnce(async (_room, _capability, bundle) => {
            published.set(addresses[this.name], bundle);
            return { address: addresses[this.name], renewalProof: 'r'.repeat(43) };
        });
        const details = await chat.connect(room, capability, remote?.address, remote?.commitment, async (text, id) => {
            const expected = await this.vault.read('product-messages', room);
            const current = expected ? JSON.parse(new TextDecoder().decode(expected)) as Array<{ id: string; text: string }> : [];
            const next = current.some((item) => item.id === id) ? current : [...current, { id, text }];
            return { updates: [{ recordType: 'product-messages', recordId: room, expected, next: new TextEncoder().encode(JSON.stringify(next)).buffer as ArrayBuffer }],
                afterCommit: () => { this.received.push(text); } };
        });
        jest.mocked(publishVodozemacBundle).mockReset();
        return details.ownFingerprint;
    }
    async say(text: string): Promise<string> {
        const id = await this.chat.sendWithReceipt(text);
        this.sent.push({ clientId: id, text, sentAt: Date.now() });
        return id;
    }
    async close(): Promise<void> { await this.chat.close(false); }
    /** Everything shown from the contact except the "could not be opened" markers. */
    texts(): string[] { return this.received.filter((text) => text !== UNDECRYPTABLE_NOTICE); }
    async repairState() { return parseRepairState(await this.vault.read(SESSION_REPAIR_RECORD, room)); }
    async outbox() { return await this.vault.json<Array<{ clientId?: string; terminallyRejected?: true; encryptAgain?: true }>>('modern-outbox') ?? []; }
}

/** Two checked contacts who have already written to each other. `bobBefore` is Bob's vault before his reply. */
const connected = async (options: { check?: boolean } = {}) => {
    const relay = new Relay();
    const alice = new Person(relay, 'alice'), bob = new Person(relay, 'bob');
    const commitment = { bob: await bob.open(), alice: '' };
    commitment.alice = await alice.open({ address: addresses.bob, commitment: commitment.bob });
    await alice.say('hello');
    await relay.settle();
    if (options.check !== false) { await alice.chat.verifyContact(true); await bob.chat.verifyContact(true); }
    const bobBefore = bob.vault.snapshot();
    await bob.say('hi');
    await relay.settle();
    expect([alice.texts(), bob.texts()]).toEqual([['hi'], ['hello']]);
    const reopen = async (person: Person) => { await person.open({ address: addresses[other(person.name)], commitment: commitment[other(person.name)] }); };
    /** Bob's vault goes back to before his reply, so Alice's next message (a normal one) cannot be opened. */
    const breakBob = async () => { await bob.close(); bob.vault.values = new Map(bobBefore); await reopen(bob); };
    const mark = relay.submitted.length;
    return { relay, alice, bob, reopen, breakBob, sinceSetup: (from: Name) => relay.submitted.slice(mark).filter((item) => item.from === from) };
};
const preKey = (envelope: EncryptedEnvelope) => isPreKeyWire((envelope.data as { olmMessage: string }).olmMessage);

beforeEach(() => {
    offset = 0; published.clear();
    jest.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
    jest.spyOn(DeviceProofClient.prototype, 'acquire').mockResolvedValue({ deviceAuthorizationProof: { nonce: 'unit-proof' }, proofNonce: 'unit-proof' } as never);
    jest.mocked(fetchVodozemacBundle).mockImplementation(async (_room, _capability, address) => structuredClone(published.get(address)!));
    jest.mocked(renewVodozemacBundle).mockImplementation(async (_room, _capability, address, _proof, bundle) => { published.set(address, bundle); });
    jest.mocked(claimVodozemacOneTimeKey).mockImplementation(async (_room, _capability, address, id) => {
        const bundle = published.get(address)!;
        const claimed = bundle.oneTimeKeys.find((item) => item.id === id);
        if (!claimed) throw new Error('claimed already');
        published.set(address, { ...bundle, oneTimeKeys: bundle.oneTimeKeys.filter((item) => item.id !== id) });
        return claimed;
    });
});
afterEach(async () => { sessionRepairRollout.sendRequests = true; await Promise.all(open.splice(0).map((chat) => chat.close(false).catch(() => undefined))); jest.restoreAllMocks(); });
jest.setTimeout(60_000);

describe('K3-308 N+1 with real Olm', () => {
    it('a broken session is renewed and every undelivered message arrives exactly once', async () => {
        const { relay, alice, bob, breakBob, sinceSetup } = await connected();
        await breakBob();
        const ids = [await alice.say('one'), await alice.say('two')];
        await relay.settle();
        expect(relay.requests).toMatchObject([{ from: 'bob', forwarded: true }]);
        expect(bob.texts().slice(1).sort()).toEqual(['one', 'two']); // 'hello' first, from the setup
        expect([alice.notes, bob.notes]).toEqual([['Secure session renewed'], ['Secure session renewed']]);
        expect(ids.map((id) => alice.states.get(id))).toEqual(['accepted', 'accepted']);
        expect(await alice.outbox()).toEqual([]);
        expect(sinceSetup('alice').filter((item) => preKey(item.envelope)).length).toBeGreaterThanOrEqual(3); // the session start and both copies
        expect(await bob.chat.getContact()).toMatchObject({ verification: 'verified', changeStatus: 'unchanged' });
        expect((await bob.repairState()).armedUntil).toBeLessThanOrEqual(Date.now() + 5 * MINUTE); // K3-304: an answer leaves 5 minutes
        await bob.say('back'); await relay.settle(); await alice.say('again'); await relay.settle();
        expect(alice.texts()).toEqual(['hi', 'back']);
        expect(bob.texts().filter((text) => text === 'again')).toHaveLength(1);
        expect(relay.requests).toHaveLength(1);
    });

    it('the first message of a session was lost: no session on the other side, repaired the same way', async () => {
        const { relay, alice, bob, reopen } = await connected();
        await bob.close();
        await bob.vault.delete('vodozemac-session', room);
        const mode = (await bob.vault.json<Record<string, unknown>>('conversation-protocol'))!;
        delete mode.sessionId;
        await bob.vault.write('conversation-protocol', room, new TextEncoder().encode(JSON.stringify(mode)).buffer as ArrayBuffer);
        await reopen(bob);
        await alice.say('lost'); await relay.settle();
        expect(relay.requests).toHaveLength(1);
        expect(bob.texts()).toEqual(['hello', 'lost']);
        await bob.say('thanks'); await relay.settle();
        expect(alice.texts()).toEqual(['hi', 'thanks']);
    });

    it('a message that arrived but whose receipt was lost is not shown twice, and then counts as delivered', async () => {
        const { relay, alice, bob, breakBob } = await connected();
        relay.loseReceipts = true;
        const id = await alice.say('arrived'); await relay.settle();
        relay.loseReceipts = false;
        expect(alice.states.get(id)).toBe('stored');
        const seen = [...bob.vault.values].filter(([key]) => key.startsWith('modern-seen') || key.startsWith('product-messages'));
        await breakBob();
        seen.forEach(([key, value]) => bob.vault.values.set(key, value)); // only the session went back
        await alice.say('next'); await relay.settle();
        expect(bob.texts()).toEqual(['hello', 'arrived', 'next']);
        expect(alice.states.get(id)).toBe('accepted');
    });

    it('a different identity key is refused while a request waits, and the session and check stay', async () => {
        const { relay, alice, bob, breakBob } = await connected();
        await breakBob();
        relay.holdRequests = true;
        await alice.say('one'); await relay.settle();
        expect((await bob.repairState()).armedUntil).toBeGreaterThan(Date.now() + 6 * DAY);
        const mallory = olm.account.createAccount();
        const identity = JSON.parse(mallory.identityKeys()) as { curve25519: string; ed25519: string };
        const url = (value: string) => value.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        const target = published.get(addresses.bob)!;
        const fresh = (n: number): EncryptedEnvelope => {
            const session = mallory.createOutboundSession(target.identity.curve25519.replace(/-/g, '+').replace(/_/g, '/'),
                target.oneTimeKeys[n].key.replace(/-/g, '+').replace(/_/g, '/')) as unknown as { encrypt(value: Uint8Array): string };
            return { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1, olmMessage: session.encrypt(new Uint8Array([1, 1, 120])) } };
        };
        const deliver = (envelope: EncryptedEnvelope) => relay.clients.bob.handler!({ conversationId: room, channel: 'message', envelope, senderRoutingId: addresses.alice, messageId: 'm' } as never);
        const sessionBefore = await bob.vault.read('vodozemac-session', room);
        // The relay still publishes the pinned key: Olm itself refuses the other sender.
        await expect(deliver(fresh(0))).resolves.toEqual({ outcome: 'retryable' });
        // The relay publishes the other key: the usual identity check, never a repair.
        const real = published.get(addresses.alice)!;
        published.set(addresses.alice, { ...real, identity: { curve25519: url(identity.curve25519), ed25519: url(identity.ed25519) } });
        await expect(deliver(fresh(1))).resolves.toEqual({ outcome: 'permanent-rejection', reasonClass: 'identity-changed' });
        published.set(addresses.alice, real);
        expect(Buffer.from((await bob.vault.read('vodozemac-session', room))!)).toEqual(Buffer.from(sessionBefore!));
        expect(bob.notes).toEqual([]);
        expect(await fingerprintVodozemacIdentity(real.identity)).toBe((await bob.chat.getContact())!.identityId);
        // The real answer still works.
        relay.releaseRequests(); await relay.settle();
        expect(bob.texts()).toEqual(['hello', 'one']);
    });

    it('a contact without the feature gets nothing new; the chat says so; after its update the request goes out', async () => {
        const { relay, alice, bob, reopen, breakBob } = await connected();
        await alice.close(); alice.features = OLD; await reopen(alice);
        await breakBob();
        await alice.say('one'); await relay.settle();
        expect(relay.requests).toEqual([]);
        expect(bob.notices.at(-1)).toBe('peer-needs-update');
        await alice.close(); alice.features = NEW; await reopen(alice); await relay.settle();
        expect(relay.requests).toMatchObject([{ from: 'bob', forwarded: true }]);
        expect(bob.notices.at(-1)).toBeUndefined();
        expect(bob.texts()).toEqual(['hello', 'one']);
    });

    it('a request waits for an offline contact for days, and goes out when the contact joins', async () => {
        const { relay, alice, bob, reopen, breakBob } = await connected();
        await bob.close();
        await alice.say('one');
        await alice.close();
        await breakBob(); await relay.settle();
        expect(relay.requests).toEqual([]);
        expect(bob.notices.at(-1)).toBeUndefined(); // unknown, not "too old"
        offset += 3 * DAY;
        await reopen(alice); await relay.settle();
        expect(relay.requests).toMatchObject([{ from: 'bob', forwarded: true }]);
        expect(bob.texts()).toEqual(['hello', 'one']);
    });

    it.each([[6, true], [8, false]])('Amendment B (a): a release N contact answers with its next message %d days later: accepted %s', async (days, accepted) => {
        const { relay, alice, bob, breakBob } = await connected();
        await breakBob();
        relay.holdRequests = true;
        await alice.say('one'); await relay.settle();
        sessionRepairRollout.sendRequests = false; // the contact honours as release N: it only retires its session
        relay.releaseRequests(); await relay.settle();
        sessionRepairRollout.sendRequests = true;
        expect(alice.notes).toEqual(['Secure session renewed']);
        expect(bob.notes).toEqual([]);
        offset += days * DAY;
        await alice.say('days later'); await relay.settle();
        expect(bob.notes).toEqual(accepted ? ['Secure session renewed'] : []);
        expect(bob.texts().includes('days later')).toBe(accepted);
    });

    it('a captured request replayed later changes nothing', async () => {
        const { relay, alice, bob, breakBob } = await connected();
        await breakBob();
        await alice.say('one'); await relay.settle();
        const [{ request }] = relay.requests;
        const session = Buffer.from((await alice.vault.read('vodozemac-session', room))!);
        offset += 7 * MINUTE; // still inside the request's own lifetime plus skew, outside the "renewed just now" window
        await expect(alice.chat.honourSessionRepairRequest(request)).resolves.toBe(false);
        expect(Buffer.from((await alice.vault.read('vodozemac-session', room))!)).toEqual(session);
        expect(alice.notes).toHaveLength(1);
        expect(bob.texts()).toEqual(['hello', 'one']);
    });

    it('both sides ask at once: one working session each way, nothing lost or doubled', async () => {
        const { relay, alice, bob } = await connected();
        (globalThis as { __K3NCRYPT_TEST_ONLY_DIAGNOSTICS__?: boolean }).__K3NCRYPT_TEST_ONLY_DIAGNOSTICS__ = true;
        try {
            relay.holdRequests = true;
            await alice.chat.testOnlyRequestSignedSessionRepair(); await bob.chat.testOnlyRequestSignedSessionRepair();
            relay.releaseRequests();
            await relay.settle();
        } finally { delete (globalThis as { __K3NCRYPT_TEST_ONLY_DIAGNOSTICS__?: boolean }).__K3NCRYPT_TEST_ONLY_DIAGNOSTICS__; }
        for (const text of ['1', '2', '3']) {
            await alice.say(`a${text}`); await bob.say(`b${text}`); await relay.settle();
        }
        expect(alice.received).toEqual(['hi', 'b1', 'b2', 'b3']);
        expect(bob.received).toEqual(['hello', 'a1', 'a2', 'a3']);
        expect(relay.requests).toHaveLength(2);
    });

    it('at most 3 requests an hour, however often the contact joins', async () => {
        const { relay, alice, bob, reopen, breakBob } = await connected();
        await breakBob();
        relay.forwarding = false;
        await alice.say('one'); await relay.settle();
        for (let n = 0; n < 4; n += 1) { await alice.close(); await reopen(alice); await relay.settle(); }
        expect(relay.requests).toHaveLength(3);
        expect(bob.notes).toEqual([]);
        relay.forwarding = true; offset += 61 * MINUTE;
        await alice.close(); await reopen(alice); await relay.settle();
        expect(relay.requests).toHaveLength(4);
        expect(bob.texts()).toEqual(['hello', 'one']);
    });

    it('an unchecked contact is never asked', async () => {
        const { relay, alice, breakBob } = await connected({ check: false });
        await breakBob();
        await alice.say('one'); await relay.settle();
        expect(relay.requests).toEqual([]);
    });

    it('switched off: nothing is sent, and a contact who asks is honoured as in release N', async () => {
        const { relay, alice, bob, breakBob, sinceSetup } = await connected();
        await breakBob();
        relay.holdRequests = true;
        await alice.say('one'); await relay.settle();
        sessionRepairRollout.sendRequests = false;
        const before = sinceSetup('alice').length;
        relay.releaseRequests(); await relay.settle();
        expect(alice.notes).toEqual(['Secure session renewed']);
        expect(sinceSetup('alice')).toHaveLength(before); // no session start, no re-sent copy
        await bob.close(); await breakBob();
        const asked = relay.requests.length;
        await alice.say('two'); await relay.settle();
        expect(relay.requests).toHaveLength(asked);
    });

    it('stopped between honouring and re-sending: the next open finishes the re-send set', async () => {
        const { relay, alice, bob, reopen, breakBob } = await connected();
        await breakBob();
        let honoured = false;
        relay.holdRequests = true;
        await alice.say('one'); await alice.say('two'); await relay.settle();
        alice.vault.beforeCommit = (updates) => {
            if (honoured) throw new Error('stopped');
            honoured = updates.some((item) => item.recordType === 'session-repair-replay-v1');
        };
        relay.releaseRequests();
        for (let n = 0; n < 200 && !honoured; n += 1) await new Promise((done) => setTimeout(done, 5));
        await new Promise((done) => setTimeout(done, 50));
        expect((await alice.outbox()).filter((item) => item.encryptAgain)).toHaveLength(2);
        await alice.close();
        alice.vault.beforeCommit = undefined;
        await reopen(alice); await relay.settle();
        expect(bob.texts()).toEqual(['hello', 'one', 'two']);
        expect(await alice.outbox()).toEqual([]);
    });

    it('re-sends only messages of the last 7 days that are still in history', async () => {
        const { relay, alice, bob, breakBob } = await connected();
        await breakBob();
        relay.holdRequests = true;
        const old = await alice.say('old');
        await alice.say('deleted'); await alice.say('recent'); await relay.settle();
        alice.sent.splice(alice.sent.findIndex((item) => item.text === 'deleted'), 1);
        const index = alice.sent.findIndex((item) => item.clientId === old);
        alice.sent[index] = { ...alice.sent[index], sentAt: Date.now() - 7 * DAY - 1 };
        relay.releaseRequests(); await relay.settle();
        expect(bob.texts()).toEqual(['hello', 'recent']);
        expect(alice.dropped).toBe(1);
        expect((await alice.outbox()).map((item) => item.clientId)).toEqual([old]);
    });
});
