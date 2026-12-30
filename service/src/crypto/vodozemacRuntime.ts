import { testDiagnosticsEnabled } from '../utils/testDiagnostics';
import type { CryptoSession, SecureRecordUpdate, SecureStorage } from '../core/contracts';
import { VodozemacCryptoSession, type VodozemacSessionHandle } from '../core/vodozemacCryptoSession';
import { PersistentVodozemacIdentity, type VodozemacAccountFactory } from '../identity/vodozemacIdentity';
import { VodozemacSessionStore, type VodozemacSessionFactory } from '../identity/vodozemacSessionStore';
import type { MessagingIdentity } from '../core/contracts';
import { VodozemacBoundaryError } from './vodozemacErrors';
import { AsyncMutex } from '../utils/asyncMutex';
import type { VodozemacPublicBundle } from '../identity/vodozemacBundle';

const TRANSACTION_RECORD_TYPE = 'vodozemac-commit';
type CommitPhase = 'prepared' | 'account-written' | 'committed';
interface CommitMarker { version: 1; conversationId: string; sessionId: string; phase: CommitPhase; }
const equalBytes = (left: ArrayBuffer | undefined, right: ArrayBuffer | undefined): boolean => {
    if (left === undefined || right === undefined) return left === right;
    if (left.byteLength !== right.byteLength) return false;
    const a = new Uint8Array(left);
    const b = new Uint8Array(right);
    return a.every((byte, index) => byte === b[index]);
};
const MAX_FIRST_PREKEY_ACCOUNT_CAS_RETRIES = 3;
class RetryableFirstPrekeyAccountConflict extends Error {}
const isAccountOnlyFirstPrekeyConflict = (updates: readonly SecureRecordUpdate[], durable: readonly (ArrayBuffer | undefined)[]): boolean =>
    updates.length >= 2 && durable.length === updates.length &&
    !equalBytes(durable[0], updates[0].expected) &&
    updates.slice(1).every((item, index) => equalBytes(durable[index + 1], item.expected));

export type InboundAcceptanceUpdateBuilder = (plaintext: ArrayBuffer) => Promise<readonly SecureRecordUpdate[]>;
/** Every record of one acceptance except the account and the current session, and whether the opened session is current from now on. */
export type SessionPlacement = (plaintext: ArrayBuffer, opened: { readonly sessionId: string; readonly bytes: ArrayBuffer; readonly current?: ArrayBuffer }) =>
    Promise<{ readonly updates: readonly SecureRecordUpdate[]; readonly current: boolean }>;
/** Another write came first. Nothing was stored; the same message can be opened again. */
export class OpenedSessionConflict extends Error {}
export interface OutboundSessionInitialization {
    conversationId: string;
    recipientIdentityKey: string;
    recipientOneTimeKey: string;
    /** K3-308 honouring: the stored session this one replaces in the same commit (already retired in memory). */
    replacesStoredSession?: ArrayBuffer;
}
export type OutboundAcceptanceUpdateBuilder = (
    envelope: import('../core/contracts').EncryptedEnvelope,
    sessionId: string,
) => Promise<readonly SecureRecordUpdate[]>;

export type VodozemacLifecycleState =
    | 'uninitialized'
    | 'crypto-ready'
    | 'identity-restored'
    | 'session-establishing'
    | 'active'
    | 'persisted'
    | 'closed'
    | 'error';

export interface VodozemacBindings {
    readonly protocolVersion: 1;
    readonly accountFactory: VodozemacAccountFactory;
    readonly sessionFactory: VodozemacSessionFactory;
}

export type VodozemacBindingsLoader = () => Promise<VodozemacBindings>;

/**
 * Explicit owner for the modern protocol. It deliberately accepts only opaque
 * factories and handles; UI code cannot access account keys or pickles.
 */
export class VodozemacRuntime {
    private lastInboundFailureStage?: 'wasm-authentication' | 'session-state' | 'persistence';
    private lastInboundEntry?: { lifecycle: VodozemacLifecycleState; identityPresent: boolean; bindingsPresent: boolean; senderPresent: boolean; messagePresent: boolean };
    private lastInboundStage?: 'input-ready' | 'wasm-called' | 'wasm-returned' | 'session-created' | 'session-serialized' | 'returned';
    private state: VodozemacLifecycleState = 'uninitialized';
    private bindings?: VodozemacBindings;
    private identity?: PersistentVodozemacIdentity;
    private session?: VodozemacCryptoSession;
    private conversationId?: string;
    private sessionStore?: VodozemacSessionStore;
    private readonly sessionMutex = new AsyncMutex();

    constructor(
        private readonly storage: SecureStorage,
        private readonly loadBindings: VodozemacBindingsLoader,
    ) {}

    public get lifecycle(): VodozemacLifecycleState { return this.state; }
    public get activeSessionId(): string | undefined { return this.session?.sessionId(); }

    /**
     * K3-307: drops the in-memory session so a verified fresh pre-key session can replace it. The durable session
     * record is replaced by the caller's single CAS; if that fails the caller restores the old session.
     */
    public retireActiveSession(): void {
        this.requireState('active', 'persisted');
        this.session?.destroy();
        this.session = undefined;
        this.state = 'identity-restored';
    }

    /**
     * Narrow application boundary for authenticated call composition. The
     * opaque session adapter is returned only while the modern session is
     * active; its identity/account handles and persistence keys never leave
     * this runtime.
     */
    public getAuthenticatedSession(): CryptoSession {
        this.requireState('active', 'persisted');
        if (!this.session?.ready) throw new VodozemacBoundaryError('MISSING_SESSION', 'No active conversation session.');
        const runtime = this;
        const boundSession = this.session;
        const check = (): void => {
            runtime.requireState('active', 'persisted');
            if (runtime.session !== boundSession) throw new VodozemacBoundaryError('MISSING_SESSION', 'Session binding expired.');
        };
        return Object.freeze({
            get encrypted() { return runtime.session === boundSession && boundSession.encrypted; },
            get ready() { return runtime.session === boundSession && boundSession.ready && ['active', 'persisted'].includes(runtime.state); },
            initialize: async () => { throw new Error('Session initialization belongs to the runtime.'); },
            encrypt: async (channel, plaintext) => { check(); return runtime.encrypt(channel, plaintext); },
            decrypt: async (channel, envelope) => { check(); return runtime.decrypt(channel, envelope); },
            destroy: () => { check(); runtime.close(); },
        } satisfies CryptoSession);
    }

    public async initialize(): Promise<void> {
        this.requireState('uninitialized');
        try {
            const bindings = await this.loadBindings();
            if (bindings.protocolVersion !== 1) {
                throw new VodozemacBoundaryError('UNSUPPORTED_PROTOCOL', 'Unsupported modern crypto protocol.');
            }
        this.bindings = bindings;
        this.sessionStore = new VodozemacSessionStore(this.storage, bindings.sessionFactory);
        await this.recoverPendingCommit();
        this.state = 'crypto-ready';
        } catch (error) {
            this.state = 'error';
            if (error instanceof VodozemacBoundaryError) throw error;
            throw new VodozemacBoundaryError('WASM_INIT_FAILED', 'Modern crypto is unavailable.');
        }
    }

    public async restoreOrCreateIdentity(): Promise<MessagingIdentity> {
        this.requireState('crypto-ready');
        const bindings = this.bindings;
        if (!bindings) throw new VodozemacBoundaryError('WASM_INIT_FAILED', 'Modern crypto is unavailable.');
        this.identity = new PersistentVodozemacIdentity(this.storage, bindings.accountFactory);
        try {
            const value = await this.identity.getOrCreate();
            this.state = 'identity-restored';
            return value;
        } catch {
            this.state = 'error';
            throw new VodozemacBoundaryError('CORRUPTED_ACCOUNT', 'The private identity could not be restored.');
        }
    }

    public async persistIdentity(): Promise<void> {
        this.requireState('identity-restored', 'active', 'persisted');
        if (!this.identity) throw new VodozemacBoundaryError('CORRUPTED_ACCOUNT', 'The private identity is unavailable.');
        try { await this.identity.persistAccount(); }
        catch { throw new VodozemacBoundaryError('CORRUPTED_ACCOUNT', 'The private identity could not be persisted.'); }
    }

    /** Returns public pre-key material for explicit publication by the caller. */
    public async getPublicBundle(): Promise<VodozemacPublicBundle> {
        this.requireState('identity-restored', 'active', 'persisted');
        if (!this.identity) throw new VodozemacBoundaryError('CORRUPTED_ACCOUNT', 'The private identity is unavailable.');
        try { return await this.identity.getPublicBundle(); }
        catch { throw new VodozemacBoundaryError('CORRUPTED_ACCOUNT', 'The public identity could not be read.'); }
    }

    /** Signs canonical device-lifecycle control data without exposing identity keys. */
    public async signControlEvent(payload: Uint8Array): Promise<string> {
        this.requireState('identity-restored', 'active', 'persisted');
        if (!this.identity) throw new VodozemacBoundaryError('CORRUPTED_ACCOUNT', 'The private identity is unavailable.');
        try { return await this.identity.signControlEvent(payload); }
        catch { throw new VodozemacBoundaryError('WASM_INIT_FAILED', 'Identity control signing is unavailable.'); }
    }

    /** Marks the current public pre-key set as published and persists the account. */
    public async markPublicKeysPublished(): Promise<void> {
        this.requireState('identity-restored', 'active', 'persisted');
        if (!this.identity) throw new VodozemacBoundaryError('CORRUPTED_ACCOUNT', 'The private identity is unavailable.');
        try { await this.identity.markPublicKeysPublished(); }
        catch { throw new VodozemacBoundaryError('CORRUPTED_ACCOUNT', 'The public keys could not be persisted.'); }
    }

    public async replenishOneTimeKeys(minimum = 10): Promise<void> {
        this.requireState('identity-restored', 'active', 'persisted');
        if (!this.identity) throw new VodozemacBoundaryError('CORRUPTED_ACCOUNT', 'The private identity is unavailable.');
        try { await this.identity.replenishOneTimeKeys(minimum); }
        catch { throw new VodozemacBoundaryError('CORRUPTED_ACCOUNT', 'The one-time keys could not be replenished.'); }
    }

    /** Accepts an already-established opaque handle from the reviewed protocol flow. */
    public async establishSession(conversationId: string, handle: VodozemacSessionHandle, expectedSessionId: string): Promise<void> {
        this.requireState('identity-restored', 'persisted');
        if (!conversationId || !handle || !expectedSessionId) {
            throw new VodozemacBoundaryError('IDENTITY_MISMATCH', 'The conversation session identity is invalid.');
        }
        this.state = 'session-establishing';
        try {
            const session = new VodozemacCryptoSession(handle);
            await session.initialize(expectedSessionId);
            this.session = session;
            this.conversationId = conversationId;
            this.state = 'active';
        } catch {
            this.state = 'error';
            throw new VodozemacBoundaryError('IDENTITY_MISMATCH', 'The conversation session could not be established.');
        }
    }

    public async establishOutboundSession(
        conversationId: string,
        recipientIdentityKey: string,
        recipientOneTimeKey: string,
    ): Promise<void> {
        this.requireState('identity-restored', 'persisted');
        if (!this.identity || !recipientIdentityKey || !recipientOneTimeKey) {
            throw new VodozemacBoundaryError('IDENTITY_MISMATCH', 'The recipient identity is invalid.');
        }
        try {
            const handle = await this.identity.withAccount(async (account) => {
                if (!account.createOutboundSession) throw new VodozemacBoundaryError('UNSUPPORTED_PROTOCOL', 'Outbound modern sessions are unavailable.');
                return account.createOutboundSession(recipientIdentityKey, recipientOneTimeKey);
            });
            await this.establishSession(conversationId, handle, handle.sessionId());
            await this.commitAccountAndSession();
        } catch (error) {
            if (error instanceof VodozemacBoundaryError) throw error;
            throw new VodozemacBoundaryError('IDENTITY_MISMATCH', 'The outbound session could not be established.');
        }
    }

    public async establishInboundSession(
        conversationId: string,
        senderIdentityKey: string,
        preKeyMessage: string,
    ): Promise<ArrayBuffer> {
        this.lastInboundEntry = { lifecycle: this.state, identityPresent: !!this.identity, bindingsPresent: !!this.bindings, senderPresent: !!senderIdentityKey, messagePresent: !!preKeyMessage };
        try { this.requireState('identity-restored', 'persisted'); }
        catch (error) { this.lastInboundFailureStage = 'session-state'; throw error; }
        if (!this.identity || !senderIdentityKey || !preKeyMessage) {
            throw new VodozemacBoundaryError('IDENTITY_MISMATCH', 'The sender identity is invalid.');
        }
        let result: import('../identity/vodozemacIdentity').VodozemacInboundSessionResult;
        try {
            this.lastInboundStage = 'input-ready';
            result = await this.identity.withAccount(async (account) => {
                if (!account.createInboundSession) throw new VodozemacBoundaryError('UNSUPPORTED_PROTOCOL', 'Inbound modern sessions are unavailable.');
                this.lastInboundStage = 'wasm-called';
                const inbound = account.createInboundSession(senderIdentityKey, preKeyMessage);
                this.lastInboundStage = 'wasm-returned';
                return inbound;
            });
        } catch (error) {
            this.lastInboundFailureStage = 'wasm-authentication';
            if (error instanceof VodozemacBoundaryError) throw error;
            throw new VodozemacBoundaryError('INVALID_CIPHERTEXT', 'The inbound session message could not be accepted.');
        }
        let handle: VodozemacSessionHandle;
        try {
            handle = result.takeSession();
            await this.establishSession(conversationId, handle, handle.sessionId());
            this.lastInboundStage = 'session-created';
        } catch (error) {
            this.lastInboundFailureStage = 'session-state';
            if (error instanceof VodozemacBoundaryError) throw error;
            throw new VodozemacBoundaryError('CORRUPTED_SESSION', 'The inbound session state could not be established.');
        }
        try {
            await this.commitAccountAndSession();
            this.lastInboundStage = 'session-serialized';
            const plaintext = result.plaintext();
            try { this.lastInboundStage = 'returned'; return plaintext.buffer.slice(plaintext.byteOffset, plaintext.byteOffset + plaintext.byteLength) as ArrayBuffer; }
            finally { plaintext.fill(0); }
        } catch (error) {
            this.lastInboundFailureStage = 'persistence';
            if (error instanceof VodozemacBoundaryError) throw error;
            throw new VodozemacBoundaryError('CORRUPTED_SESSION', 'The inbound session could not be persisted.');
        }
    }

    /**
     * K3-308, K3-304: opens a message with a kept session. `place` prepares every record of the acceptance and says whether
     * that session is the current one from now on; all of it is one compare-and-swap, and the session in memory changes only
     * after it. False when this session cannot open the message (nothing written); acceptance and commit errors propagate.
     */
    public async openKeptAndCommit(conversationId: string, envelope: Parameters<VodozemacCryptoSession['decrypt']>[1], kept: Uint8Array, place: SessionPlacement): Promise<boolean> {
        return this.sessionMutex.runExclusive(async () => {
            this.requireState('identity-restored', 'active', 'persisted');
            const factory = this.bindings?.sessionFactory;
            if (!factory || !this.storage.compareAndSwapRecords) return false;
            let session: VodozemacCryptoSession | undefined;
            let plaintext: ArrayBuffer | undefined;
            try {
                let handle: VodozemacSessionHandle | undefined;
                try {
                    handle = factory.loadSession(kept);
                    session = new VodozemacCryptoSession(handle);
                    await session.initialize(handle.sessionId());
                } catch { if (!session) handle?.free?.(); return false; }
                try { plaintext = await session.decrypt('message', envelope); } catch { return false; }
                if (await this.commitOpenedSession(conversationId, session, plaintext, place)) session = undefined;
                return true;
            } finally {
                if (plaintext) new Uint8Array(plaintext).fill(0);
                kept.fill(0);
                session?.destroy();
            }
        });
    }

    /**
     * K3-304: makes a new session from a pre-key message while the current one stays, and lets `place` decide which of the
     * two is current from now on. The account, the sessions and the acceptance are one compare-and-swap; until it is done
     * nothing in memory changed, so a tab that closes, or a failure, leaves the current session as it was. False when no
     * session can be made. The plaintext still has its two frame bytes.
     */
    public async openNewAndCommit(conversationId: string, senderIdentityKey: string, preKeyMessage: string, place: SessionPlacement): Promise<boolean> {
        return this.sessionMutex.runExclusive(async () => {
            this.requireState('active', 'persisted');
            const identity = this.identity;
            if (!identity || !this.storage.compareAndSwapRecords) return false;
            let session: VodozemacCryptoSession | undefined;
            let plaintext: ArrayBuffer | undefined;
            let committed = false;
            // Start from the stored account, so keys another open chat added meanwhile are not written over.
            identity.lock();
            try {
                const expected = await this.storage.read('vodozemac-account', 'local');
                try {
                    const inbound = await identity.withAccount(async (account) => account.createInboundSession!(senderIdentityKey, preKeyMessage));
                    const handle = inbound.takeSession();
                    session = new VodozemacCryptoSession(handle);
                    await session.initialize(handle.sessionId());
                    const source = inbound.plaintext();
                    plaintext = source.slice().buffer as ArrayBuffer;
                    source.fill(0);
                } catch { return false; }
                const next = await identity.serializeAccountForCommit();
                const current = await this.commitOpenedSession(conversationId, session, plaintext, place, { recordType: 'vodozemac-account', recordId: 'local', expected, next });
                committed = true;
                if (current) session = undefined;
                return true;
            } finally {
                if (plaintext) new Uint8Array(plaintext).fill(0);
                session?.destroy();
                if (!committed) identity.lock(); // the next use reads the stored account again
            }
        });
    }

    /** Under the session lock: one commit for an opened session that is not the current one. True when it is now; the caller keeps it otherwise. */
    private async commitOpenedSession(conversationId: string, session: VodozemacCryptoSession, plaintext: ArrayBuffer, place: SessionPlacement, account?: SecureRecordUpdate): Promise<boolean> {
        const stored = await this.storage.read('vodozemac-session', conversationId);
        const serialized = session.saveSession();
        const bytes = serialized.slice().buffer as ArrayBuffer;
        serialized.fill(0);
        try {
            const placed = await place(plaintext, { sessionId: session.sessionId(), bytes: bytes.slice(0), current: stored?.slice(0) });
            const updates: SecureRecordUpdate[] = [...(account ? [account] : []),
                // Also when it stays: the decision was made for exactly this current session.
                ...(placed.current ? [{ recordType: 'vodozemac-session', recordId: conversationId, expected: stored, next: bytes }]
                    : account && stored ? [{ recordType: 'vodozemac-session', recordId: conversationId, expected: stored, next: stored }] : []), ...placed.updates];
            this.assertUniqueUpdates(updates);
            let done: boolean;
            try { done = await this.storage.compareAndSwapRecords!(updates); }
            catch (error) {
                const durable = await Promise.all(updates.map((item) => this.storage.read(item.recordType, item.recordId)));
                if (!updates.every((item, index) => equalBytes(durable[index], item.next))) throw error;
                done = true;
            }
            if (!done) throw new OpenedSessionConflict('Inbound acceptance transaction conflicted.');
            if (!placed.current) return false;
            this.session?.destroy();
            this.session = session;
            this.conversationId = conversationId;
            this.state = 'active';
            return true;
        } finally {
            new Uint8Array(bytes).fill(0);
            if (stored) new Uint8Array(stored).fill(0);
        }
    }

    /** Decrypt an established-session message and atomically commit its ratchet plus acceptance records. */
    public async decryptAndCommitInbound(
        channel: 'message',
        envelope: Parameters<VodozemacCryptoSession['decrypt']>[1],
        buildUpdates: InboundAcceptanceUpdateBuilder,
    ): Promise<void> {
        return this.sessionMutex.runExclusive(async () => {
            this.requireState('active', 'persisted');
            if (!this.session || !this.conversationId || !this.storage.compareAndSwapRecords) {
                throw new VodozemacBoundaryError('CORRUPTED_SESSION', 'The inbound message could not be safely accepted.');
            }
            const session = this.session;
            const conversationId = this.conversationId;
            const sessionId = session.sessionId();
            let expectedSession: ArrayBuffer | undefined;
            let nextSession: ArrayBuffer | undefined;
            let plaintext: ArrayBuffer | undefined;
            let acceptanceUpdates: readonly SecureRecordUpdate[] = [];
            let updates: readonly SecureRecordUpdate[] = [];
            let mutated = false;
            let acceptanceBuildError: unknown;
            try {
                expectedSession = await this.storage.read('vodozemac-session', conversationId);
                if (!expectedSession) throw new Error('Persisted inbound session is missing.');
                const current = await this.storage.read('vodozemac-session', conversationId);
                const matches = equalBytes(current, expectedSession);
                if (current) new Uint8Array(current).fill(0);
                if (!matches) throw new Error('Persisted inbound session changed.');

                mutated = true;
                try { plaintext = await session.decrypt(channel, envelope); }
                catch { throw new VodozemacBoundaryError('INVALID_CIPHERTEXT', 'The message could not be decrypted.'); }
                try { acceptanceUpdates = await buildUpdates(plaintext); }
                catch (error) { acceptanceBuildError = error; throw error; }
                nextSession = this.serializeCurrentSession();
                updates = [
                    { recordType: 'vodozemac-session', recordId: conversationId, expected: expectedSession, next: nextSession },
                    ...acceptanceUpdates,
                ];
                this.assertUniqueUpdates(updates);
                new Uint8Array(plaintext).fill(0);
                plaintext = undefined;

                let committed: boolean;
                try { committed = await this.storage.compareAndSwapRecords(updates); }
                catch (commitError) {
                    const durable = await Promise.all(updates.map((item) => this.storage.read(item.recordType, item.recordId)));
                    try {
                        if (updates.every((item, index) => equalBytes(durable[index], item.next))) {
                            this.state = 'active';
                            return;
                        }
                        if (equalBytes(durable[0], expectedSession)) {
                            await this.restoreSessionSnapshot(expectedSession, sessionId);
                            mutated = false;
                        } else {
                            this.quarantineSession();
                            mutated = false;
                        }
                    } finally { durable.forEach((value) => { if (value) new Uint8Array(value).fill(0); }); }
                    if (acceptanceBuildError) throw acceptanceBuildError;
                    throw commitError;
                }
                if (committed) {
                    this.state = 'active';
                    return;
                }
                const durableSession = await this.storage.read('vodozemac-session', conversationId);
                try {
                    if (equalBytes(durableSession, expectedSession)) await this.restoreSessionSnapshot(expectedSession, sessionId);
                    else this.quarantineSession();
                    mutated = false;
                } finally { if (durableSession) new Uint8Array(durableSession).fill(0); }
                throw new Error('Inbound acceptance transaction conflicted.');
            } catch (error) {
                if (plaintext) new Uint8Array(plaintext).fill(0);
                if (mutated && expectedSession) {
                    try {
                        const durableSession = await this.storage.read('vodozemac-session', conversationId);
                        if (equalBytes(durableSession, expectedSession)) await this.restoreSessionSnapshot(expectedSession, sessionId);
                        else this.quarantineSession();
                        if (durableSession) new Uint8Array(durableSession).fill(0);
                    } catch { this.quarantineSession(); }
                }
                if (acceptanceBuildError) throw acceptanceBuildError;
                throw error instanceof VodozemacBoundaryError ? error
                    : new VodozemacBoundaryError('CORRUPTED_SESSION', 'The inbound message could not be safely accepted.');
            } finally {
                if (expectedSession) new Uint8Array(expectedSession).fill(0);
                if (nextSession) new Uint8Array(nextSession).fill(0);
                for (const update of updates.length > 0 ? updates : acceptanceUpdates) {
                    if (update.expected) new Uint8Array(update.expected).fill(0);
                    new Uint8Array(update.next).fill(0);
                }
            }
        });
    }

    /** Establish a pre-key session and commit account, session, and receiver acceptance as one CAS. */
    public async establishInboundSessionAndCommit(
        conversationId: string,
        senderIdentityKey: string,
        preKeyMessage: string,
        buildUpdates: InboundAcceptanceUpdateBuilder,
    ): Promise<void> {
        let retries = 0;
        for (;;) {
            try {
                return await this.sessionMutex.runExclusive(async () => {
            this.requireState('identity-restored', 'persisted');
            const identity = this.identity;
            if (!identity || !senderIdentityKey || !preKeyMessage || !this.storage.compareAndSwapRecords) {
                throw new VodozemacBoundaryError('IDENTITY_MISMATCH', 'The inbound session could not be safely accepted.');
            }
            let expectedAccount: ArrayBuffer | undefined;
            let expectedSession: ArrayBuffer | undefined;
            let accountNext: ArrayBuffer | undefined;
            let sessionNext: ArrayBuffer | undefined;
            let plaintext: ArrayBuffer | undefined;
            let inbound: import('../identity/vodozemacIdentity').VodozemacInboundSessionResult | undefined;
            let acceptanceUpdates: readonly SecureRecordUpdate[] = [];
            let updates: readonly SecureRecordUpdate[] = [];
            let accountMayHaveMutated = false;
            let acceptanceBuildError: unknown;
            try {
                expectedAccount = await this.storage.read('vodozemac-account', 'local');
                expectedSession = await this.storage.read('vodozemac-session', conversationId);
                accountMayHaveMutated = true;
                inbound = await identity.withAccount(async (account) => {
                    if (!account.createInboundSession) throw new VodozemacBoundaryError('UNSUPPORTED_PROTOCOL', 'Inbound modern sessions are unavailable.');
                    return account.createInboundSession(senderIdentityKey, preKeyMessage);
                });
                const handle = inbound.takeSession();
                await this.establishSession(conversationId, handle, handle.sessionId());
                const source = inbound.plaintext();
                plaintext = source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength) as ArrayBuffer;
                source.fill(0);
                try { acceptanceUpdates = await buildUpdates(plaintext); }
                catch (error) { acceptanceBuildError = error; throw error; }
                new Uint8Array(plaintext).fill(0);
                plaintext = undefined;

                accountNext = await identity.serializeAccountForCommit();
                sessionNext = this.serializeCurrentSession();
                updates = [
                    { recordType: 'vodozemac-account', recordId: 'local', expected: expectedAccount, next: accountNext },
                    { recordType: 'vodozemac-session', recordId: conversationId, expected: expectedSession, next: sessionNext },
                    ...acceptanceUpdates,
                ];
                this.assertUniqueUpdates(updates);

                let committed: boolean;
                try { committed = await this.storage.compareAndSwapRecords(updates); }
                catch (commitError) {
                    const durable = await Promise.all(updates.map((item) => this.storage.read(item.recordType, item.recordId)));
                    try {
                        if (updates.every((item, index) => equalBytes(durable[index], item.next))) {
                            this.state = 'active';
                            accountMayHaveMutated = false;
                            return;
                        }
                        if (isAccountOnlyFirstPrekeyConflict(updates, durable)) {
                            await this.resetUncommittedFirstSession(identity);
                            accountMayHaveMutated = false;
                            throw new RetryableFirstPrekeyAccountConflict();
                        }
                        const unchanged = updates.every((item, index) => equalBytes(durable[index], item.expected));
                        if (unchanged) {
                            await this.resetUncommittedFirstSession(identity);
                            accountMayHaveMutated = false;
                        } else {
                            this.quarantineSession();
                            identity.lock();
                            this.identity = undefined;
                            this.state = 'error';
                            accountMayHaveMutated = false;
                        }
                    } finally { durable.forEach((value) => { if (value) new Uint8Array(value).fill(0); }); }
                    if (acceptanceBuildError) throw acceptanceBuildError;
                    throw commitError;
                }
                if (committed) {
                    this.state = 'active';
                    accountMayHaveMutated = false;
                    return;
                }
                const durable = await Promise.all(updates.map((item) => this.storage.read(item.recordType, item.recordId)));
                try {
                    if (isAccountOnlyFirstPrekeyConflict(updates, durable)) {
                        await this.resetUncommittedFirstSession(identity);
                        accountMayHaveMutated = false;
                        throw new RetryableFirstPrekeyAccountConflict();
                    }
                    const unchanged = updates.every((item, index) => equalBytes(durable[index], item.expected));
                    if (unchanged) {
                        await this.resetUncommittedFirstSession(identity);
                        accountMayHaveMutated = false;
                    } else {
                        this.quarantineSession();
                        identity.lock();
                        this.identity = undefined;
                        this.state = 'error';
                        accountMayHaveMutated = false;
                    }
                } finally { durable.forEach((value) => { if (value) new Uint8Array(value).fill(0); }); }
                throw new Error('Inbound acceptance transaction conflicted.');
            } catch (error) {
                if (error instanceof RetryableFirstPrekeyAccountConflict) throw error;
                if (plaintext) new Uint8Array(plaintext).fill(0);
                if (accountMayHaveMutated) {
                    try {
                        const durableAccount = await this.storage.read('vodozemac-account', 'local');
                        const durableSession = await this.storage.read('vodozemac-session', conversationId);
                        const unchanged = equalBytes(durableAccount, expectedAccount) && equalBytes(durableSession, expectedSession);
                        if (unchanged) await this.resetUncommittedFirstSession(identity);
                        else {
                            this.quarantineSession();
                            identity.lock();
                            this.identity = undefined;
                            this.state = 'error';
                        }
                        if (durableAccount) new Uint8Array(durableAccount).fill(0);
                        if (durableSession) new Uint8Array(durableSession).fill(0);
                    } catch {
                        this.quarantineSession();
                        identity.lock();
                        this.identity = undefined;
                        this.state = 'error';
                    }
                }
                if (acceptanceBuildError) throw acceptanceBuildError;
                if (error instanceof RetryableFirstPrekeyAccountConflict) throw error;
                throw error instanceof VodozemacBoundaryError ? error
                    : new VodozemacBoundaryError('CORRUPTED_SESSION', 'The inbound message could not be safely accepted.');
            } finally {
                for (const value of [expectedAccount, expectedSession, accountNext, sessionNext]) {
                    if (value) new Uint8Array(value).fill(0);
                }
                for (const update of updates.length > 0 ? updates : acceptanceUpdates) {
                    if (update.recordType === 'vodozemac-account' || update.recordType === 'vodozemac-session') continue;
                    if (update.expected) new Uint8Array(update.expected).fill(0);
                    new Uint8Array(update.next).fill(0);
                }
                if (inbound) { try { inbound.plaintext().fill(0); } catch { /* already cleared */ } }
            }
                });
            } catch (error) {
                if (!(error instanceof RetryableFirstPrekeyAccountConflict) || retries >= MAX_FIRST_PREKEY_ACCOUNT_CAS_RETRIES) throw error;
                retries += 1;
            }
        }
    }

    public testOnlyInboundFailureStage(): string | undefined {
        if (!testDiagnosticsEnabled()) throw new Error('Test-only diagnostics are disabled.');
        return this.lastInboundFailureStage;
    }

    public testOnlyInboundEntry(): typeof this.lastInboundEntry {
        if (!testDiagnosticsEnabled()) throw new Error('Test-only diagnostics are disabled.');
        return this.lastInboundEntry;
    }
    public testOnlyInboundStage(): typeof this.lastInboundStage {
        if (!testDiagnosticsEnabled()) throw new Error('Test-only diagnostics are disabled.');
        return this.lastInboundStage;
    }

    public async restoreSession(conversationId: string, expectedSessionId: string): Promise<void> {
        this.requireState('identity-restored', 'persisted');
        if (!this.sessionStore) throw new VodozemacBoundaryError('WASM_INIT_FAILED', 'Modern crypto is unavailable.');
        let stage: 'session-load' | 'session-bind' = 'session-load';
        try {
            const handle = await this.sessionStore.load(conversationId);
            stage = 'session-bind';
            await this.establishSession(conversationId, handle, expectedSessionId);
        } catch (error) {
            if (error instanceof VodozemacBoundaryError) throw error;
            const missingRecord = stage === 'session-load' && error instanceof Error && error.message === 'Vodozemac session state is missing.';
            this.state = missingRecord ? 'identity-restored' : 'error';
            const failure = new VodozemacBoundaryError('CORRUPTED_SESSION', 'The conversation session could not be restored.');
            Object.assign(failure, { restoreFailureCategory: stage === 'session-load'
                ? missingRecord ? 'session-record-missing' : 'session-load-failed'
                : 'session-bind-failed' });
            throw failure;
        }
    }

    public async encrypt(channel: 'message' | 'signaling', plaintext: ArrayBuffer) {
        return this.sessionMutex.runExclusive(async () => {
            this.requireState('active', 'persisted');
            if (!this.session) throw new VodozemacBoundaryError('MISSING_SESSION', 'No active conversation session.');
            let envelope;
            try { envelope = await this.session.encrypt(channel, plaintext); }
            catch { this.quarantineSession(); throw new VodozemacBoundaryError('INVALID_CIPHERTEXT', 'The message could not be encrypted.'); }
            try {
                // No commit marker: the result leaves only after this one write, so either stored state is safe after a crash.
                await this.persistSessionUnsafe();
                return envelope;
            } catch {
                this.quarantineSession();
                throw new VodozemacBoundaryError('CORRUPTED_SESSION', 'The message could not be safely persisted.');
            }
        });
    }

    /** Encrypts once, then atomically commits the ratchet/account and caller-owned delivery records. */
    public async encryptAndCommitOutbound(
        channel: 'message',
        plaintext: ArrayBuffer,
        buildUpdates: OutboundAcceptanceUpdateBuilder,
        initialization?: OutboundSessionInitialization,
    ): Promise<import('../core/contracts').EncryptedEnvelope> {
        return this.sessionMutex.runExclusive(async () => {
            if (!this.storage.compareAndSwapRecords) {
                throw new VodozemacBoundaryError('CORRUPTED_SESSION', 'The message could not be safely persisted.');
            }
            const initial = initialization !== undefined;
            const identity = this.identity;
            let expectedAccount: ArrayBuffer | undefined;
            let expectedSession: ArrayBuffer | undefined;
            let sessionBefore: ArrayBuffer | undefined;
            let accountNext: ArrayBuffer | undefined;
            let sessionNext: ArrayBuffer | undefined;
            let updates: readonly SecureRecordUpdate[] = [];
            let conversationId = initialization?.conversationId ?? this.conversationId;
            let sessionId = '';
            let envelope: import('../core/contracts').EncryptedEnvelope | undefined;
            let mayNeedRestore = false;
            try {
                if (initialization) {
                    this.requireState('identity-restored', 'persisted');
                    if (!identity || this.session || !initialization.recipientIdentityKey || !initialization.recipientOneTimeKey || !conversationId) {
                        throw new VodozemacBoundaryError('MISSING_SESSION', 'The outbound session is unavailable.');
                    }
                    expectedAccount = await this.storage.read('vodozemac-account', 'local');
                    expectedSession = await this.storage.read('vodozemac-session', conversationId);
                    if (!expectedAccount || !equalBytes(expectedSession, initialization.replacesStoredSession)) throw new Error('The initial outbound session state changed.');
                    // Account session creation may consume or otherwise update pre-key state.
                    mayNeedRestore = true;
                    // This runs without the person sending anything, possibly long after connect: start from the stored
                    // account, so keys another open chat added meanwhile are not written over.
                    if (initialization.replacesStoredSession) identity.lock();
                    const handle = await identity.withAccount(async (account) => {
                        if (!account.createOutboundSession) throw new VodozemacBoundaryError('UNSUPPORTED_PROTOCOL', 'Outbound modern sessions are unavailable.');
                        return account.createOutboundSession(initialization.recipientIdentityKey, initialization.recipientOneTimeKey);
                    });
                    await this.establishSession(conversationId, handle, handle.sessionId());
                } else {
                    this.requireState('active', 'persisted');
                    if (!this.session || !conversationId || !this.session.ready) {
                        throw new VodozemacBoundaryError('MISSING_SESSION', 'The outbound session is unavailable.');
                    }
                    expectedSession = await this.storage.read('vodozemac-session', conversationId);
                    sessionBefore = this.serializeCurrentSession();
                    if (!expectedSession || !equalBytes(expectedSession, sessionBefore)) {
                        throw new Error('The persisted outbound session changed.');
                    }
                }

                const currentSession = this.session;
                if (!currentSession) throw new VodozemacBoundaryError('MISSING_SESSION', 'The outbound session is unavailable.');
                sessionId = currentSession.sessionId();
                mayNeedRestore = true;
                try { envelope = await currentSession.encrypt(channel, plaintext); }
                catch { throw new VodozemacBoundaryError('INVALID_CIPHERTEXT', 'The message could not be encrypted.'); }
                sessionNext = this.serializeCurrentSession();
                if (initialization) accountNext = await identity!.serializeAccountForCommit();

                for (let attempt = 0; attempt < 4; attempt += 1) {
                    const additionalUpdates = await buildUpdates(envelope, sessionId);
                    updates = [
                        ...(initialization ? [{ recordType: 'vodozemac-account', recordId: 'local', expected: expectedAccount?.slice(0), next: accountNext!.slice(0) }] : []),
                        { recordType: 'vodozemac-session', recordId: conversationId, expected: expectedSession?.slice(0), next: sessionNext.slice(0) },
                        ...additionalUpdates,
                    ];
                    this.assertUniqueUpdates(updates);

                    let committed = false;
                    try { committed = await this.storage.compareAndSwapRecords(updates); }
                    catch (commitError) {
                        const durable = await Promise.all(updates.map((item) => this.storage.read(item.recordType, item.recordId)));
                        try {
                            if (updates.every((item, index) => equalBytes(durable[index], item.next))) {
                                this.state = 'active';
                                mayNeedRestore = false;
                                return envelope;
                            }
                            if (this.outboundCryptoStateMatches(updates, durable, expectedAccount, expectedSession)) {
                                await this.restoreUncommittedOutbound(initial, identity, sessionBefore, sessionId);
                                mayNeedRestore = false;
                            } else {
                                this.quarantineSession();
                                if (identity) identity.lock();
                                this.identity = undefined;
                                mayNeedRestore = false;
                            }
                        } finally {
                            durable.forEach((value) => { if (value) new Uint8Array(value).fill(0); });
                            this.clearRecordUpdates(updates);
                            updates = [];
                        }
                        throw commitError;
                    }
                    if (committed) {
                        this.state = 'active';
                        mayNeedRestore = false;
                        return envelope;
                    }

                    const durable = await Promise.all(updates.map((item) => this.storage.read(item.recordType, item.recordId)));
                    let cryptoStateUnchanged: boolean;
                    try {
                        if (updates.every((item, index) => equalBytes(durable[index], item.next))) {
                            this.state = 'active';
                            mayNeedRestore = false;
                            return envelope;
                        }
                        cryptoStateUnchanged = this.outboundCryptoStateMatches(updates, durable, expectedAccount, expectedSession);
                    } finally {
                        durable.forEach((value) => { if (value) new Uint8Array(value).fill(0); });
                    }
                    this.clearRecordUpdates(updates);
                    updates = [];
                    if (!cryptoStateUnchanged) {
                        this.quarantineSession();
                        if (identity) identity.lock();
                        this.identity = undefined;
                        mayNeedRestore = false;
                        throw new Error('The outbound session transaction conflicted.');
                    }
                    if (attempt < 3) continue; // Rebuild only local records; retain the exact ciphertext and mutated ratchet.
                    await this.restoreUncommittedOutbound(initial, identity, sessionBefore, sessionId);
                    mayNeedRestore = false;
                    throw new Error('The outbound session transaction conflicted.');
                }
                throw new Error('The outbound session transaction could not be committed.');
            } catch (error) {
                if (mayNeedRestore) {
                    try { await this.restoreUncommittedOutbound(initial, identity, sessionBefore, sessionId); }
                    catch { this.quarantineSession(); identity?.lock(); this.identity = undefined; }
                }
                throw error instanceof VodozemacBoundaryError ? error
                    : new VodozemacBoundaryError('CORRUPTED_SESSION', 'The message could not be safely persisted.');
            } finally {
                this.clearRecordUpdates(updates);
                if (expectedAccount) new Uint8Array(expectedAccount).fill(0);
                if (expectedSession) new Uint8Array(expectedSession).fill(0);
                if (sessionBefore) new Uint8Array(sessionBefore).fill(0);
                if (accountNext) new Uint8Array(accountNext).fill(0);
                if (sessionNext) new Uint8Array(sessionNext).fill(0);
            }
        });
    }

    private outboundCryptoStateMatches(
        updates: readonly SecureRecordUpdate[],
        durable: readonly (ArrayBuffer | undefined)[],
        expectedAccount: ArrayBuffer | undefined,
        expectedSession: ArrayBuffer | undefined,
    ): boolean {
        return updates.every((item, index) => {
            if (item.recordType === 'vodozemac-session') return equalBytes(durable[index], expectedSession);
            if (item.recordType === 'vodozemac-account') return equalBytes(durable[index], expectedAccount);
            return true;
        });
    }

    private async restoreUncommittedOutbound(
        initial: boolean,
        identity: PersistentVodozemacIdentity | undefined,
        sessionBefore: ArrayBuffer | undefined,
        sessionId: string,
    ): Promise<void> {
        if (initial) {
            if (!identity) throw new Error('Outbound identity recovery is unavailable.');
            await this.resetUncommittedFirstSession(identity);
            return;
        }
        if (!sessionBefore) throw new Error('Outbound session recovery is unavailable.');
        await this.restoreSessionSnapshot(sessionBefore, sessionId);
    }

    private clearRecordUpdates(updates: readonly SecureRecordUpdate[]): void {
        for (const item of updates) {
            if (item.expected) new Uint8Array(item.expected).fill(0);
            new Uint8Array(item.next).fill(0);
        }
    }

    public async decrypt(channel: 'message' | 'signaling', envelope: Parameters<VodozemacCryptoSession['decrypt']>[1]) {
        return this.sessionMutex.runExclusive(async () => {
            this.requireState('active', 'persisted');
            if (!this.session) throw new VodozemacBoundaryError('MISSING_SESSION', 'No active conversation session.');
            let plaintext: ArrayBuffer | undefined;
            try { plaintext = await this.session.decrypt(channel, envelope); }
            catch { this.quarantineSession(); throw new VodozemacBoundaryError('INVALID_CIPHERTEXT', 'The message could not be decrypted.'); }
            try {
                // No commit marker: the result leaves only after this one write, so either stored state is safe after a crash.
                await this.persistSessionUnsafe();
                return plaintext;
            } catch {
                new Uint8Array(plaintext).fill(0);
                this.quarantineSession();
                throw new VodozemacBoundaryError('CORRUPTED_SESSION', 'The message could not be safely persisted.');
            }
        });
    }

    public async persistSession(): Promise<void> {
        await this.sessionMutex.runExclusive(() => this.persistSessionUnsafe(true));
    }

    public close(): void {
        this.session?.destroy();
        this.identity?.lock();
        this.session = undefined;
        this.identity = undefined;
        this.bindings = undefined;
        this.state = 'closed';
    }

    private async persistSessionUnsafe(keepPersisted = false): Promise<void> {
        this.requireState('active', 'persisted');
        if (!this.session || !this.conversationId || !this.sessionStore) {
            throw new VodozemacBoundaryError('MISSING_SESSION', 'No active conversation session.');
        }
        await this.sessionStore.save(this.conversationId, this.session);
        this.state = keepPersisted ? 'persisted' : 'active';
    }

    private serializeCurrentSession(): ArrayBuffer {
        if (!this.session) throw new Error('Session unavailable.');
        const serialized = this.session.saveSession();
        try { return serialized.buffer.slice(serialized.byteOffset, serialized.byteOffset + serialized.byteLength) as ArrayBuffer; }
        finally { serialized.fill(0); }
    }

    private assertUniqueUpdates(updates: readonly SecureRecordUpdate[]): void {
        const addresses = updates.map((item) => `${item.recordType}:${item.recordId}`);
        if (new Set(addresses).size !== addresses.length) throw new Error('Inbound acceptance contains duplicate records.');
    }

    private async restoreSessionSnapshot(snapshot: ArrayBuffer, sessionId: string): Promise<void> {
        const factory = this.bindings?.sessionFactory;
        if (!factory) { this.quarantineSession(); throw new Error('Session recovery unavailable.'); }
        const bytes = new Uint8Array(snapshot.slice(0));
        let recovered: VodozemacSessionHandle | undefined;
        try {
            recovered = factory.loadSession(bytes);
            const replacement = new VodozemacCryptoSession(recovered);
            await replacement.initialize(sessionId);
            this.session?.destroy();
            this.session = replacement;
            this.state = 'active';
        } catch (error) {
            recovered?.free?.();
            this.quarantineSession();
            throw error;
        } finally { bytes.fill(0); }
    }

    private async resetUncommittedFirstSession(identity: PersistentVodozemacIdentity): Promise<void> {
        this.quarantineSession();
        this.conversationId = undefined;
        identity.lock();
        this.identity = identity;
        await identity.getOrCreate();
        this.state = 'identity-restored';
    }

    /**
     * Commits an account mutation and its newly-created session with an
     * encrypted metadata marker. The marker never contains a pickle, key, or
     * plaintext. Recovery treats a commit that stopped after the account write
     * as unsafe and discards only the session record; the account mutation is
     * never rolled back. In `prepared` no session was written yet, so a stored
     * one is an earlier, valid session and stays.
     */
    private async commitAccountAndSession(): Promise<void> {
        if (!this.identity || !this.session || !this.conversationId || !this.sessionStore) {
            throw new VodozemacBoundaryError('MISSING_SESSION', 'No active conversation session.');
        }
        const markerId = 'local';
        const writeMarker = async (phase: CommitPhase): Promise<void> => {
            const marker: CommitMarker = { version: 1, conversationId: this.conversationId!, sessionId: this.session!.sessionId(), phase };
            await this.storage.write(TRANSACTION_RECORD_TYPE, markerId,
                new TextEncoder().encode(JSON.stringify(marker)).buffer as ArrayBuffer);
        };
        await writeMarker('prepared');
        await this.persistIdentity();
        await writeMarker('account-written');
        await this.persistSessionUnsafe();
        await writeMarker('committed');
        await this.storage.delete(TRANSACTION_RECORD_TYPE, markerId);
        this.state = 'persisted';
    }

    private async recoverPendingCommit(): Promise<void> {
        const bytes = await this.storage.read(TRANSACTION_RECORD_TYPE, 'local');
        if (!bytes) return;
        let marker: CommitMarker;
        try {
            marker = JSON.parse(new TextDecoder().decode(bytes)) as CommitMarker;
            if (marker?.version !== 1 || typeof marker.conversationId !== 'string' ||
                typeof marker.sessionId !== 'string' || !['prepared', 'account-written', 'committed'].includes(marker.phase)) {
                throw new Error('invalid marker');
            }
        } catch {
            await this.storage.delete(TRANSACTION_RECORD_TYPE, 'local');
            throw new VodozemacBoundaryError('CORRUPTED_SESSION', 'Modern crypto recovery metadata is invalid.');
        }
        if (marker.phase === 'account-written' && this.sessionStore) {
            await this.sessionStore.delete(marker.conversationId);
        }
        await this.storage.delete(TRANSACTION_RECORD_TYPE, 'local');
    }

    private quarantineSession(): void {
        this.session?.destroy();
        this.session = undefined;
        this.state = 'error';
    }

    private requireState(...allowed: VodozemacLifecycleState[]): void {
        if (!allowed.includes(this.state)) {
            throw new VodozemacBoundaryError('INVALID_LIFECYCLE', 'Modern crypto is not ready for this operation.');
        }
    }
}
