/**
 * K3-304 test bench: two ends of one chat with real Olm (the repository's WASM build), a clock that the test moves, and a
 * relay that delivers only when the test says so. A web end is the real `ModernConversation` with its own store. The test
 * file mocks `../api/prekeys` and `../devices/bootstrap` before it imports this.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { webcrypto } from 'crypto';
import type { EncryptedEnvelope, InboundTransportDecision, SecureRecordUpdate, SecureStorage, TransportManager } from '../core/contracts';
import type { VodozemacAccountHandle } from '../identity/vodozemacIdentity';
import type { VodozemacPublicBundle } from '../identity/vodozemacBundle';
import type { VodozemacBindings } from './vodozemacRuntime';
import { DeviceProofClient } from '../devices/deviceProofClient';
import { claimVodozemacOneTimeKey, fetchVodozemacBundle, publishVodozemacBundle, renewVodozemacBundle } from '../api/prekeys';
import { ModernConversation, UNDECRYPTABLE_NOTICE, type ResendableMessage } from './modernConversation';
import { SESSION_REPAIR_RECORD, encodeRepairState, isPreKeyWire, parseRepairState, type SessionRepairState } from './sessionRepair';

if (!globalThis.crypto) Object.defineProperty(globalThis, 'crypto', { value: webcrypto });

export interface RawSession { encrypt(value: Uint8Array): string; decrypt(wire: string): Uint8Array; sessionId(): string; free(): void }
export interface RawAccount {
    identityKeys(): string; signControlEvent(payload: Uint8Array): string; oneTimeKeys(): string; fallbackKey(): string;
    generateOneTimeKeys(count: number): void; generateFallbackKey(): void; markKeysAsPublished(): void; saveAccount(key: Uint8Array): string;
    createOutboundSession(identity: string, key: string): RawSession;
    createInboundSession(identity: string, message: string): { takeSession(): RawSession; plaintext(): Uint8Array }; free(): void;
}
/** The generated module is ESM for browsers; load the same file and the same WASM bytes in node. */
export const olm = ((): { account: { createAccount(): RawAccount; loadAccount(pickle: string, key: Uint8Array): RawAccount }; session: { loadSession(bytes: Uint8Array): never } } => {
    const pkg = resolve(__dirname, '../../../crypto-wasm/pkg');
    const source = readFileSync(resolve(pkg, 'k3ncrypt_vodozemac.js'), 'utf8')
        .replace(/^export class /gm, 'class ').replace(/^export \{.*$/gm, '').replace(/import\.meta\.url/g, '""');
    // eslint-disable-next-line no-new-func -- the repository's own generated file, in this test's realm
    const module = new Function(`${source}\nreturn { initSync, account: K3ncryptAccount, session: K3ncryptSession };`)();
    module.initSync({ module: readFileSync(resolve(pkg, 'k3ncrypt_vodozemac_bg.wasm')) });
    return module;
})();
export const standard = (value: string) => value.replace(/-/g, '+').replace(/_/g, '/');
export const url = (value: string) => value.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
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

export const room = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export type Name = 'anna' | 'bela';
export const addresses: Record<Name, string> = { anna: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', bela: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' };
export const other = (name: Name): Name => name === 'anna' ? 'bela' : 'anna';
const capability = Buffer.alloc(32, 9).toString('base64url');
export const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const FEATURES = ['join-introduction-v1', 'room-message-v1', 'session-repair-auth-v1'];

/** The time of every end; it moves only when the test moves it. */
export const clock = { now: 1_800_000_000_000 };
export const published = new Map<string, VodozemacPublicBundle>();
const open: ModernConversation[] = [];

export type Signed = { canonicalUnsignedJson: string; signature: string };
export interface Letter { readonly relayId: string; readonly id: string; readonly envelope: EncryptedEnvelope; readonly at: number }
export const wireOf = (envelope: EncryptedEnvelope): string => (envelope.data as { olmMessage: string }).olmMessage;

export class Vault implements SecureStorage {
    values = new Map<string, ArrayBuffer>();
    /** Throws to stop the tab before this commit. */
    beforeCommit?: (updates: readonly SecureRecordUpdate[]) => void;
    /** Throws after this commit is stored: the tab closes before it learns of it. */
    afterCommit?: (updates: readonly SecureRecordUpdate[]) => void;
    async compareAndSwapRecords(updates: readonly SecureRecordUpdate[]): Promise<boolean> {
        const same = (left?: ArrayBuffer, right?: ArrayBuffer) => left === undefined || right === undefined ? left === right : Buffer.from(left).equals(Buffer.from(right));
        this.beforeCommit?.(updates);
        if (updates.some((item) => !same(this.values.get(`${item.recordType}:${item.recordId}`), item.expected))) return false;
        for (const item of updates) this.values.set(`${item.recordType}:${item.recordId}`, item.next.slice(0));
        this.afterCommit?.(updates);
        return true;
    }
    async initializeWithPassphrase() {} async unlock() {} lock() {} async changeUnlockSecret() {} isLocked() { return false; }
    async read(type: string, id: string) { return this.values.get(`${type}:${id}`)?.slice(0); }
    async write(type: string, id: string, value: ArrayBuffer) { this.values.set(`${type}:${id}`, value.slice(0)); }
    async delete(type: string, id: string) { this.values.delete(`${type}:${id}`); }
    async listRecordIds(type: string) { return { recordIds: [...this.values.keys()].filter((id) => id.startsWith(`${type}:`)).map((id) => id.slice(type.length + 1)), truncated: false }; }
    async withVodozemacPickleKey<T>(operation: (key: Uint8Array) => Promise<T>) { return operation(new Uint8Array(32)); }
    json<T>(type: string, id = room): T | undefined { const bytes = this.values.get(`${type}:${id}`); return bytes && JSON.parse(new TextDecoder().decode(bytes)) as T; }
    put(type: string, value: unknown, id = room) { this.values.set(`${type}:${id}`, new TextEncoder().encode(JSON.stringify(value)).buffer as ArrayBuffer); }
}

/** A web client: the real conversation. What it sends waits in `out`; the test hands it to the other end. */
export class WebEnd {
    vault = new Vault();
    chat!: ModernConversation;
    readonly out: Letter[] = [];
    /** Requests that left, with what the relay will say; `relaySays` decides. */
    readonly requests: Signed[] = [];
    relaySays: (request: Signed) => boolean | undefined | Promise<boolean | undefined> = () => true;
    readonly received: Array<{ id: string; text: string }> = [];
    readonly notices: Array<string | undefined> = [];
    readonly notes: string[] = [];
    history: ResendableMessage[] = [];
    fingerprint = '';
    /** False: the contact has not joined, so nothing is known about its app. */
    contactHere = true;
    private readonly waiters = new Set<() => void>();
    private status?: (id: string, status: 'accepted' | 'rejected') => void;
    private handler?: (message: never) => Promise<boolean | InboundTransportDecision>;
    private sequence = 0;
    constructor(readonly name: Name) {}

    private transport(): TransportManager {
        const transport = {
            start: async () => undefined, stop: async () => undefined, join: async () => undefined,
            setEnvelopeHandler: (handler: WebEnd['handler']) => { this.handler = handler; },
            setDeliveryStatusHandler: (handler: WebEnd['status']) => { this.status = handler; },
            sendEnvelope: async (_channel: unknown, envelope: EncryptedEnvelope) => {
                const relayId = `${this.name}-${this.sequence += 1}`;
                const item = (this.vault.json<Array<{ clientId?: string; envelope?: EncryptedEnvelope }>>('modern-outbox') ?? []).find((each) => each.envelope && wireOf(each.envelope) === wireOf(envelope));
                this.out.push({ relayId, id: item?.clientId ?? relayId, envelope, at: clock.now });
                return { id: relayId };
            },
            peerSupportsFeature: (feature: string) => this.contactHere && FEATURES.includes(feature),
            waitForPeerJoin: () => {
                let finish: (joined: boolean) => void = () => undefined;
                const promise = new Promise<boolean>((done) => { finish = done; });
                const waiter = () => { this.waiters.delete(waiter); finish(true); };
                this.waiters.add(waiter);
                return { promise, cancel: () => { this.waiters.delete(waiter); finish(false); } };
            },
            requestSessionRepair: async (_timeout: unknown, request: Signed) => { this.requests.push(request); return this.relaySays(request); },
            onSessionRepairRequested: () => undefined,
            activeTransport: () => transport,
        };
        return transport as unknown as TransportManager;
    }

    async open(remote?: { name: Name; fingerprint: string }): Promise<void> {
        const chat = new ModernConversation(this.vault, loader, this.transport());
        open.push(chat);
        this.chat = chat;
        chat.onSessionRepaired((note) => this.notes.push(note));
        chat.onSessionRepairNotice((notice) => this.notices.push(notice));
        chat.setResendSource({ history: async () => this.history });
        jest.mocked(publishVodozemacBundle).mockImplementationOnce(async (_room, _capability, bundle) => {
            published.set(addresses[this.name], bundle);
            return { address: addresses[this.name], renewalProof: 'r'.repeat(43) };
        });
        const details = await chat.connect(room, capability, remote && addresses[remote.name], remote?.fingerprint, async (text, id) => ({
            updates: [{ recordType: 'product-messages', recordId: id, expected: await this.vault.read('product-messages', id), next: new TextEncoder().encode(text).buffer as ArrayBuffer }],
            afterCommit: () => { if (!this.received.some((item) => item.id === id)) this.received.push({ id, text }); } }));
        jest.mocked(publishVodozemacBundle).mockReset();
        this.fingerprint = details.ownFingerprint;
        await this.flush();
    }
    async restart(peer: { name: Name; fingerprint: string }): Promise<void> { await this.close(); await this.open(peer); }
    async close(): Promise<void> { await this.chat.close(false).catch(() => undefined); this.waiters.clear(); }

    /** Until everything this end started by itself is done. */
    async flush(): Promise<void> {
        const locks = this.chat as unknown as Record<'receiveMutex' | 'repairRequestMutex' | 'deliveryMutex', { runExclusive(work: () => Promise<void>): Promise<void> }>;
        for (let n = 0; n < 3; n += 1) for (const lock of ['receiveMutex', 'repairRequestMutex', 'deliveryMutex'] as const) {
            await new Promise((done) => setImmediate(done));
            await locks[lock].runExclusive(async () => undefined);
        }
    }
    async write(text: string): Promise<string> {
        const id = await this.chat.sendWithReceipt(text);
        this.history.push({ clientId: id, text, sentAt: clock.now });
        await this.flush();
        return id;
    }
    async take(letter: Letter, from: Name = other(this.name)): Promise<'taken' | 'held' | 'dropped'> {
        const decision = await this.handler!({ conversationId: room, channel: 'message', envelope: letter.envelope, senderRoutingId: addresses[from], messageId: letter.relayId } as never);
        await this.flush();
        const outcome = typeof decision === 'boolean' ? decision ? 'accepted' : 'retryable' : decision.outcome;
        return outcome === 'accepted' ? 'taken' : outcome === 'retryable' ? 'held' : 'dropped';
    }
    async delivered(relayId: string, accepted = true): Promise<void> { this.status?.(relayId, accepted ? 'accepted' : 'rejected'); await this.flush(); }
    /** The contact joins the room: what is wanted may be asked now. */
    async joined(): Promise<void> {
        // Without a wait in progress: as when the chat is opened.
        if (this.waiters.size > 0) for (const waiter of [...this.waiters]) waiter();
        else void (this.chat as unknown as { sendPendingRepairRequest(): Promise<void> }).sendPendingRepairRequest();
        await this.flush();
    }
    async honour(request: Signed): Promise<boolean> { const honoured = await this.chat.honourSessionRepairRequest(request); await this.flush(); return honoured; }

    texts(): string[] { return this.received.filter((item) => item.text !== UNDECRYPTABLE_NOTICE).map((item) => item.text); }
    markers(): number { return this.received.filter((item) => item.text === UNDECRYPTABLE_NOTICE).length; }
    state(): SessionRepairState { return parseRepairState(this.vault.values.get(`${SESSION_REPAIR_RECORD}:${room}`)?.slice(0)); }
    setState(state: SessionRepairState): void { this.vault.values.set(`${SESSION_REPAIR_RECORD}:${room}`, encodeRepairState(state)); }
    session(): string | undefined {
        const mode = this.vault.json<{ sessionId?: string }>('conversation-protocol');
        return this.vault.values.has(`vodozemac-session:${room}`) ? mode?.sessionId : undefined;
    }
    /** The session and all that is known about it is gone, the messages stay. The chat is opened again. */
    async lose(peer: { name: Name; fingerprint: string }): Promise<void> {
        await this.close();
        for (const type of ['vodozemac-session', 'vodozemac-session-archive-v1', SESSION_REPAIR_RECORD, 'conversation-session-audit']) this.vault.values.delete(`${type}:${room}`);
        const mode = this.vault.json<Record<string, unknown>>('conversation-protocol')!;
        delete mode.sessionId;
        this.vault.put('conversation-protocol', mode);
        await this.open(peer);
    }
}

export const isStart = (letter: Letter): boolean => isPreKeyWire(wireOf(letter.envelope));

/** Two checked web clients that have written to each other. */
export const webPair = async (): Promise<{ anna: WebEnd; bela: WebEnd }> => {
    const anna = new WebEnd('anna'), bela = new WebEnd('bela');
    await bela.open();
    await anna.open({ name: 'bela', fingerprint: bela.fingerprint });
    await anna.write('hello');
    await pass(anna, bela);
    await anna.chat.verifyContact(true); await bela.chat.verifyContact(true);
    await bela.write('hi');
    await pass(bela, anna);
    expect([anna.texts(), bela.texts()]).toEqual([['hi'], ['hello']]);
    return { anna, bela };
};
/** Hands over what waits from one end to the other, in order; what is held stays first. The answers come back as receipts. */
export const pass = async (from: WebEnd, to: WebEnd): Promise<void> => {
    while (from.out.length > 0) {
        const answer = await to.take(from.out[0]);
        if (answer === 'held') return;
        await from.delivered(from.out.shift()!.relayId, answer === 'taken');
    }
};

export const benchBefore = (): void => {
    clock.now = 1_800_000_000_000; published.clear();
    jest.spyOn(Date, 'now').mockImplementation(() => clock.now);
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
};
export const closeAll = async (): Promise<void> => { await Promise.all(open.splice(0).map((chat) => chat.close(false).catch(() => undefined))); };
