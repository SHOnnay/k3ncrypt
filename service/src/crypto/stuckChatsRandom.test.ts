/**
 * K3-304: random order of delivery, offline times, restarts and lost sessions for two ends of one chat, with fixed seeds.
 * A web end is the real conversation with real Olm. The Android app and older versions are models of their rules, as read
 * from their code: `ANDROID` (the rules of K3-304, with the shared pure rules and Android's own way to hold a message),
 * `BETA56` and `BETA55`.
 *
 * K3NCRYPT_STUCK_SEEDS=1-200 and K3NCRYPT_STUCK_REPORT=<file> run more and write every result.
 */
import { appendFileSync } from 'fs';
import type { EncryptedEnvelope } from '../core/contracts';
import { fingerprintVodozemacIdentity } from '../identity/vodozemacIdentity';
import { decodeRoomMessage, encodeRoomMessageV1 } from './roomMessageV1';
import { canonicalRepairRequest, REPAIR_REQUEST_MAX_LIFETIME_MS } from './sessionRepairRequest';
import { afterRefusal, beginRepairRequest, currentTrouble, decideRepair, emptyRepairState, gaveUp, mayHonourRequest, onUndecryptable, settledState, withdrawRequest,
    type ArchivedSession, type SessionRepairState, type StoredRequest } from './sessionRepair';
import { currentJustAnswered, placeHonoured, placeKeptSession, placeNewSession, placeOnCurrent, readableArchive } from './sessionPlaces';
import { addresses, benchBefore, clock, closeAll, DAY, HOUR, MINUTE, olm, other, published, room, standard, url, WebEnd, wireOf, type Letter, type Name, type RawAccount, type RawSession, type Signed } from './stuckChats.harness';

jest.mock('../api/prekeys', () => ({
    publishVodozemacBundle: jest.fn(), fetchVodozemacBundle: jest.fn(), claimVodozemacOneTimeKey: jest.fn(), renewVodozemacBundle: jest.fn(),
    fetchAuthenticatedRoutingIdentity: jest.fn(), replenishAuthenticatedPrekeys: jest.fn(),
}));
jest.mock('../devices/bootstrap', () => ({
    bootstrapFirstDevice: jest.fn(async (_signer: unknown, input: { deviceId: string; deviceIdentityReference: string }) => ({
        accountIdentityReference: 'account-test', deviceId: input.deviceId, deviceIdentityReference: input.deviceIdentityReference, trustEpoch: 1,
    })),
}));

type Rules = 'WEB' | 'ANDROID' | 'BETA56' | 'BETA55';
/** IN_ORDER: a held message holds back the later ones. OVERTAKING: a live one may pass it, as in the relay. */
const ORDERS = ['IN_ORDER', 'OVERTAKING', 'SHUFFLED'] as const;
type Order = typeof ORDERS[number];
/** LONG: contacts are away for weeks and requests are not handed over. LOST: a request may also be lost without the asker knowing. */
type Away = 'NO' | 'LONG' | 'LOST';
type Answer = 'taken' | 'held' | 'dropped';
const checked = { verification: 'verified', changeStatus: 'unchanged', identityId: 'contact' };

/** mulberry32: the same numbers for the same seed on every machine. */
const numbers = (seed: number) => {
    let a = seed * 7919;
    const next = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    return { below: (n: number) => Math.floor(next() * n), coin: () => next() < 0.5 };
};

/** What the test needs from either end. */
interface End {
    readonly name: Name; readonly rules: Rules;
    online: boolean; box: Letter[];
    requests: number[]; repairs: number[];
    /** Every text written, by message id: a re-sent copy keeps its id. */
    readonly sent: Map<string, { text: string; at: number }>;
    readonly markers: Set<string>;
    fingerprint: string;
    ask?: (request: Signed) => boolean | undefined;
    seen(): string[];
    session(): string | undefined;
    write(text: string): Promise<void>;
    outgoing(): Letter[];
    delivered(letter: Letter, accepted: boolean): Promise<void>;
    take(letter: Letter): Promise<Answer>;
    joined(): Promise<void>;
    inTrouble(): boolean;
    gaveUp(): boolean;
    honour(request: Signed): Promise<void>;
    restart(): Promise<void>;
    lose(restored: boolean): Promise<void>;
}

class RealWebEnd implements End {
    readonly rules = 'WEB';
    online = true; box: Letter[] = []; requests: number[] = []; repairs: number[] = [];
    readonly sent = new Map<string, { text: string; at: number }>(); readonly markers = new Set<string>();
    ask?: (request: Signed) => boolean | undefined;
    readonly web: WebEnd;
    peer!: { name: Name; fingerprint: string };
    constructor(readonly name: Name) { this.web = new WebEnd(name); this.web.relaySays = (request) => { this.requests.push(clock.now); return this.ask!(request); }; }
    get fingerprint() { return this.web.fingerprint; }
    seen() { return this.web.texts(); }
    session() { return this.web.session(); }
    async write(text: string) { this.sent.set(await this.web.write(text), { text, at: clock.now }); }
    outgoing() { return this.web.out.splice(0); }
    async delivered(letter: Letter, accepted: boolean) { await this.web.delivered(letter.relayId, accepted); }
    private async counted<T>(work: () => Promise<T>): Promise<T> {
        const before = this.web.state().repairs, result = await work(), after = this.web.state().repairs;
        if (after.length > before.length || (after.length > 0 && after.at(-1) !== before.at(-1))) this.repairs.push(clock.now);
        return result;
    }
    take(letter: Letter) { return this.counted(() => this.web.take(letter)); }
    joined() { return this.web.joined(); }
    /** Something is wanted, or a request has no answer yet. */
    inTrouble() { const { pendingSince, armedUntil } = this.web.state(); return pendingSince !== undefined || (armedUntil ?? 0) > clock.now + 5 * MINUTE; }
    gaveUp() { const state = currentTrouble(this.web.state(), clock.now); return state.pendingSince !== undefined && gaveUp(state, clock.now); }
    async honour(request: Signed) { await this.counted(() => this.web.honour(request)); }
    restart() { return this.web.restart(this.peer); }
    async lose() { await this.web.lose(this.peer); this.requests = []; this.repairs = []; }
}

/** What the models share: an account, letters, and messages by id. */
abstract class Model implements End {
    abstract readonly rules: Rules;
    online = true; box: Letter[] = []; requests: number[] = []; repairs: number[] = [];
    readonly sent = new Map<string, { text: string; at: number }>(); readonly markers = new Set<string>();
    ask?: (request: Signed) => boolean | undefined;
    fingerprint = ''; peerFingerprint = '';
    protected account: RawAccount = olm.account.createAccount();
    protected current?: RawSession;
    protected readonly shown = new Map<string, string>(); protected readonly tries = new Map<string, number>();
    private readonly seenWires = new Set<string>(); private readonly receipts = new Set<string>();
    private out: Letter[] = []; private sequence = 0; private unread = 0;
    constructor(readonly name: Name) {}
    async start() {
        const identity = JSON.parse(this.account.identityKeys()) as { curve25519: string; ed25519: string };
        const keys = { curve25519: url(identity.curve25519), ed25519: url(identity.ed25519) };
        this.fingerprint = await fingerprintVodozemacIdentity(keys);
        published.set(addresses[this.name], { ...published.values().next().value!, identity: keys, oneTimeKeys: [] });
        this.freshKeys();
    }
    freshKeys() {
        this.account.generateOneTimeKeys(20);
        const bundle = published.get(addresses[this.name])!;
        const keys = (JSON.parse(this.account.oneTimeKeys()) as string[]).map((key) => ({ id: url(key), key: url(key) }));
        this.account.markKeysAsPublished();
        published.set(addresses[this.name], { ...bundle, oneTimeKeys: keys });
    }
    seen() { return [...this.shown.values()]; }
    session() { return this.current?.sessionId(); }
    outgoing() { return this.out.splice(0); }
    async delivered(letter: Letter, accepted: boolean) { if (accepted) this.receipts.add(letter.id); }
    protected newSession(): RawSession {
        const address = addresses[other(this.name)], bundle = published.get(address)!, [key, ...rest] = bundle.oneTimeKeys;
        if (!key) throw new Error('no key left');
        published.set(address, { ...bundle, oneTimeKeys: rest });
        return this.account.createOutboundSession(standard(bundle.identity.curve25519), standard(key.key));
    }
    protected id() { return `${this.name === 'anna' ? 'a' : 'b'}0000000-0000-4000-8000-${String(this.sequence += 1).padStart(12, '0')}`; }
    protected queue(session: RawSession, id: string, kind: 'text' | 'session-start', text: string) {
        const frame = encodeRoomMessageV1({ roomId: room, senderIdentityReference: this.fingerprint, recipientIdentityReference: this.peerFingerprint, eventId: id, kind, payload: new TextEncoder().encode(text) });
        const envelope: EncryptedEnvelope = { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1, olmMessage: session.encrypt(new Uint8Array([1, 1, ...frame])) } };
        this.out.push({ relayId: `${this.name}-${this.sequence += 1}`, id, envelope, at: clock.now });
    }
    protected answerOn(session: RawSession) {
        this.queue(session, this.id(), 'session-start', '');
        for (const [id, { text }] of this.sent) if (!this.receipts.has(id)) this.queue(session, id, 'text', text);
    }
    async write(text: string) {
        if (!this.mayWrite()) return;
        this.current ??= this.newSession();
        const id = this.id(); this.sent.set(id, { text, at: clock.now }); this.queue(this.current, id, 'text', text);
    }
    protected mayWrite() { return true; }
    protected opened(session: RawSession, wire: string): Uint8Array | undefined { try { return session.decrypt(wire); } catch { return undefined; } }
    protected event(plain: Uint8Array): { id: string; answer: boolean; text: string } {
        const message = decodeRoomMessage(plain.slice(2), { roomId: room, senderIdentityReference: this.peerFingerprint, recipientIdentityReference: this.fingerprint }, { requireRoomMessageV1: true }) as { eventId: string; kind: string; payload: Uint8Array };
        return { id: message.eventId, answer: message.kind === 'session-start', text: new TextDecoder().decode(message.payload) };
    }
    protected show(event: { id: string; answer: boolean; text: string }) { if (!event.answer && !this.shown.has(event.id)) this.shown.set(event.id, event.text); }
    protected failed(letter: Letter, atOnce = false): Answer {
        this.tries.set(letter.relayId, (this.tries.get(letter.relayId) ?? 0) + 1);
        return atOnce || this.tries.get(letter.relayId)! >= 3 ? 'dropped' : 'held';
    }
    async take(letter: Letter): Promise<Answer> {
        const wire = wireOf(letter.envelope);
        if (this.seenWires.has(wire)) return 'taken';
        const answer = this.open(letter, wire, (JSON.parse(wire) as { message_type: number }).message_type === 0);
        if (answer !== 'held') this.seenWires.add(wire);
        return answer;
    }
    protected abstract open(letter: Letter, wire: string, start: boolean): Answer;
    protected abstract wantsToAsk(): boolean;
    protected handover(_forwarded: boolean | undefined): void { /* only new rules care */ }
    async joined() {
        if (!this.wantsToAsk()) return;
        this.requests.push(clock.now);
        const text = canonicalRepairRequest({ roomId: room, requesterRoutingId: addresses[this.name], targetRoutingId: addresses[other(this.name)], requesterIdentityReference: this.fingerprint,
            nonce: Buffer.from(`${this.name}${this.unread += 1}`.padEnd(16, '.')).toString('base64url'), createdAt: clock.now, expiresAt: clock.now + REPAIR_REQUEST_MAX_LIFETIME_MS });
        this.handover(this.ask!({ canonicalUnsignedJson: text, signature: url(this.account.signControlEvent(new TextEncoder().encode(text))) }));
    }
    inTrouble() { return false; }
    gaveUp() { return false; }
    abstract honour(request: Signed): Promise<void>;
    async restart() { /* a model keeps everything */ }
    async lose(_restored: boolean) { this.current = undefined; this.requests = []; this.repairs = []; }
}

/** beta.56 and beta.55: one permission is one session, a kept session is only read and only for normal messages. Beta.55 answers by dropping its session and never asks. */
class OldAndroid extends Model {
    private kept: Array<{ session: RawSession; at: number }> = [];
    private armedUntil = 0; private window = -HOUR; private wanted = false;
    constructor(name: Name, readonly rules: 'BETA56' | 'BETA55') { super(name); }
    private recent(times: number[]) { return times.filter((at) => clock.now - at < HOUR).length; }
    private fresh() { return this.repairs.some((at) => clock.now - at <= 5 * MINUTE); }
    private keep() { if (this.current) this.kept = [{ session: this.current, at: clock.now }, ...this.kept].slice(0, 2); }
    override async lose(restored: boolean) { await super.lose(restored); this.kept = []; this.armedUntil = 0; this.window = -HOUR; this.wanted = false; }
    private accept(plain: Uint8Array): Answer {
        const event = this.event(plain);
        if (event.answer && (this.wanted || clock.now - this.window <= 5 * MINUTE)) { this.wanted = false; this.window = -HOUR; this.armedUntil = 0; }
        this.show(event); return 'taken';
    }
    protected open(letter: Letter, wire: string, start: boolean): Answer {
        const plain = this.current && this.opened(this.current, wire);
        if (plain) return this.accept(plain);
        if (!start) {
            for (const { session, at } of this.kept) { const old = clock.now - at <= 7 * DAY ? this.opened(session, wire) : undefined; if (old) return this.accept(old); }
            if (clock.now - this.window > 5 * MINUTE) this.window = clock.now;
            if (!this.fresh()) this.wanted = true;
            if (this.recent(this.repairs) < 3 && this.armedUntil <= clock.now) this.armedUntil = this.window + 5 * MINUTE;
            return this.failed(letter, !this.current);
        }
        if (this.current && this.armedUntil <= clock.now) return 'held';
        let inbound;
        try { inbound = this.account.createInboundSession(standard(published.get(addresses[other(this.name)])!.identity.curve25519), wire); } catch { return 'held'; }
        if (this.current) { this.keep(); this.armedUntil = 0; this.window = -HOUR; this.wanted = false; this.repairs.push(clock.now); }
        this.current = inbound.takeSession();
        return this.accept(inbound.plaintext());
    }
    protected wantsToAsk() {
        if (this.rules === 'BETA55' || !this.wanted || this.recent(this.requests) >= 3 || this.recent(this.repairs) >= 3 || this.requests.some((at) => clock.now - at <= 5 * MINUTE)) return false;
        this.armedUntil = clock.now + 7 * DAY;
        return true;
    }
    async honour() {
        if (!this.current || this.recent(this.repairs) >= 3) return;
        const continues = this.fresh() && this.rules !== 'BETA55';
        this.repairs.push(clock.now); this.wanted = false; this.window = -HOUR;
        if (this.rules === 'BETA55') { this.keep(); this.current = undefined; return; }
        if (!continues) { this.keep(); this.current = this.newSession(); }
        this.answerOn(this.current);
    }
}

/** Android with K3-304: it holds a refused session start for ever, may be restored from a backup, and never commits a message it already has. */
class NewAndroid extends Model {
    readonly rules = 'ANDROID';
    private state: SessionRepairState = emptyRepairState();
    private archive: ArchivedSession[] = [];
    private restored = false; private lastRefused = false; private asked?: StoredRequest;
    private readonly sessions = new Map<string, RawSession>();
    /** The rules only move names of sessions; this keeps the sessions themselves. */
    private name_(session: RawSession) { this.sessions.set(session.sessionId(), session); return session.sessionId(); }
    override async lose(restored: boolean) { await super.lose(restored); this.state = emptyRepairState(); this.archive = []; this.restored = restored; this.lastRefused = false; }
    protected override mayWrite() { return !(this.restored && !this.current); }
    protected override failed(letter: Letter, atOnce = false) { return super.failed(letter, atOnce); }
    private counted(next: SessionRepairState) { if (next.repairs.length > this.state.repairs.length || next.repairs.at(-1) !== this.state.repairs.at(-1)) this.repairs.push(clock.now); this.state = next; }
    private readKept(wire: string): Answer | undefined {
        const archive = readableArchive(this.archive, clock.now);
        for (const kept of archive) {
            const plain = this.opened(this.sessions.get(kept.session)!, wire);
            if (!plain) continue;
            const event = this.event(plain);
            if (this.shown.has(event.id)) return 'taken';
            const placed = placeKeptSession({ state: this.state, archive }, kept, this.current && this.name_(this.current), kept.session, event.answer, true, clock.now);
            this.counted(placed.state); this.archive = [...placed.archive];
            if (placed.current) this.current = this.sessions.get(kept.session);
            this.show(event); return 'taken';
        }
        return undefined;
    }
    protected open(letter: Letter, wire: string, start: boolean): Answer {
        const now = clock.now; this.state = settledState(this.state, now);
        const plain = this.current && this.opened(this.current, wire);
        if (plain) {
            const event = this.event(plain);
            if (!this.shown.has(event.id)) { this.state = placeOnCurrent(this.state, event.answer, true, now); this.show(event); }
            return 'taken';
        }
        const old = this.readKept(wire);
        if (old) return old;
        if (!start) { this.state = onUndecryptable(this.state, checked, now).next; return this.failed(letter, !this.current); }
        const armed = ['accept', 'rate-limited'].includes(decideRepair(this.state, checked, 'contact', now));
        if ((this.current || this.restored) && !armed) { this.state = afterRefusal(this.state, now); return 'held'; }
        const pickle = this.account.saveAccount(new Uint8Array(32));
        let inbound;
        try { inbound = this.account.createInboundSession(standard(published.get(addresses[other(this.name)])!.identity.curve25519), wire); } catch { return this.current || this.restored ? this.failed(letter) : 'held'; }
        const event = this.event(inbound.plaintext());
        if (this.shown.has(event.id)) { this.account = olm.account.loadAccount(pickle, new Uint8Array(32)); return 'taken'; }
        const session = inbound.takeSession();
        if (!this.current && !this.restored) { this.state = placeOnCurrent(this.state, event.answer, false, now); this.current = session; }
        else {
            const placed = placeNewSession({ state: this.state, archive: this.archive }, this.current && this.name_(this.current), this.name_(session), event.answer, now);
            this.counted(placed.state); this.archive = [...placed.archive];
            if (placed.current) this.current = session;
        }
        this.show(event); return 'taken';
    }
    private want() { if (this.restored && !this.current && currentTrouble(this.state, clock.now).pendingSince === undefined) this.state = { ...this.state, pendingSince: clock.now }; }
    protected wantsToAsk() {
        this.want();
        const next = beginRepairRequest(this.state, checked, clock.now, this.lastRefused);
        if (!next) return false;
        this.asked = { askedAt: clock.now, armedUntil: next.armedUntil!, armedBefore: this.state.armedUntil }; this.state = next; this.lastRefused = false;
        return true;
    }
    protected override handover(forwarded: boolean | undefined) { if (forwarded === false) { this.lastRefused = true; this.state = withdrawRequest(this.state, this.asked!, clock.now); } }
    override inTrouble() { return this.state.pendingSince !== undefined; }
    override gaveUp() { const state = currentTrouble(this.state, clock.now); return state.pendingSince !== undefined && gaveUp(state, clock.now); }
    async honour() {
        if (!this.current && !this.restored || !mayHonourRequest(this.state, checked, clock.now)) return;
        const continues = this.current !== undefined && currentJustAnswered(this.state, clock.now);
        if (this.current) {
            const placed = placeHonoured({ state: this.state, archive: this.archive }, this.name_(this.current), continues ? 'continues' : 'fresh', clock.now);
            this.counted(placed.state); this.archive = [...placed.archive];
        } else this.counted({ ...emptyRepairState(), requests: this.state.requests, repairs: [...this.state.repairs, clock.now].slice(-16), origin: { answeredAt: clock.now, askedAt: clock.now } });
        if (!continues) this.current = this.newSession();
        this.answerOn(this.current!);
    }
}

interface Options { onlyWebLoses?: boolean; days?: number; ordinary?: boolean; away?: Away }
/**
 * `last`: the texts of the last talk that the other side did not show. `lostSilently`: earlier ones not shown and without a
 * marker of their own. `asideAfterSwitch`: texts written in the 10 minutes after the reader changed its session that the
 * reader (with new rules) set aside and that never came again, unless the writer could not know that the session was lost.
 */
interface Result { shared: boolean; held: number; heldByNew: number; last: number; twice: number; lostSilently: number; asideAfterSwitch: number; switchesInQuiet: boolean; asksAtEnd: boolean; gaveUp: number; notHandedOver: number; absences: number; overLimit: number }

class Run {
    readonly random; readonly ends: End[]; private readonly a: End; private readonly b: End;
    private texts = 0; private readonly expired = new Set<string>(); private readonly away: Away;
    private notHandedOver = 0; private absences = 0; private overLimit = 0;
    private readonly switchedAt = new Map<End, number>(); private readonly lostAt = new Map<End, number>();
    /** Written on a session the reader lost, by an end that was still on it since before the loss: it could not know. */
    private readonly unaware = new Set<string>();
    private readonly asideAfterSwitch: Array<{ to: End; id: string }> = [];
    /** Requests on their way: a web end asks by itself while it does something else. */
    private readonly asked: Array<{ to: End; request: Signed }> = [];
    constructor(readonly order: Order, seed: number, rules: readonly [Rules, Rules], readonly options: Options) {
        this.random = numbers(seed); this.away = options.away ?? 'NO';
        const end = (name: Name, which: Rules): End => which === 'WEB' ? new RealWebEnd(name) : which === 'ANDROID' ? new NewAndroid(name) : new OldAndroid(name, which);
        this.a = end('anna', rules[0]); this.b = end('bela', rules[1]); this.ends = [this.a, this.b];
        for (const each of this.ends) each.ask = (request) => this.relay(each, request);
    }
    private peer(end: End) { return end === this.a ? this.b : this.a; }
    private is(end: End, rules: Rules[]) { return rules.includes(end.rules); }
    async begin() {
        // A web end first: it publishes the only complete key bundle, which the models copy.
        const web = this.ends.filter((end): end is RealWebEnd => end instanceof RealWebEnd), models = this.ends.filter((end): end is Model => end instanceof Model);
        if (web.length === 0) throw new Error('one end is a web client');
        const [first] = web; await first.web.open();
        for (const model of models) await model.start();
        for (const model of models) model.peerFingerprint = this.peer(model).fingerprint;
        if (web[1]) { web[1].peer = { name: first.name, fingerprint: first.fingerprint }; await web[1].web.open(web[1].peer); }
        for (const end of web) end.peer = { name: other(end.name), fingerprint: this.peer(end).fingerprint };
        const starter = web[1] ?? this.peer(first);
        await starter.write('first'); this.post(starter); await this.drain(this.peer(starter));
        for (const end of web) await end.web.chat.verifyContact(true).catch(() => undefined);
        await this.peer(starter).write('second'); this.post(this.peer(starter)); await this.drain(starter);
        for (const end of web) await end.web.chat.verifyContact(true);
        if (!this.shared()) throw new Error('no shared session at the start');
    }
    private async keys() {
        for (const end of this.ends) if (published.get(addresses[end.name])!.oneTimeKeys.length < 5) { if (end instanceof Model) end.freshKeys(); else await end.restart(); }
    }
    private relay(from: End, request: Signed): boolean | undefined {
        const to = this.peer(from);
        if (from.requests.filter((at) => clock.now - at < HOUR).length > 3 && this.is(from, ['WEB', 'ANDROID'])) this.overLimit += 1;
        if (!from.online || !to.online) { this.notHandedOver += 1; return false; }
        const unknown = this.away !== 'NO' && this.random.below(4) === 0;
        if (!(unknown && this.away === 'LOST' && this.random.coin())) this.asked.push({ to, request });
        return unknown ? undefined : true;
    }
    private async answers() {
        while (this.asked.length > 0) { const { to, request } = this.asked.shift()!; await this.keys(); await this.watched(to, () => to.honour(request)); this.post(to); }
    }
    private async watched<T>(end: End, work: () => Promise<T>): Promise<T> {
        const was = end.session(), result = await work(), is = end.session();
        if (is !== was && is !== undefined) this.switchedAt.set(end, clock.now);
        return result;
    }
    private post(from: End) { this.peer(from).box.push(...from.outgoing()); }
    async write(from: End) {
        clock.now += 1; await this.keys();
        const before = from.sent.size; await from.write(`${from.name} ${this.texts++}`); this.post(from);
        const lost = this.lostAt.get(this.peer(from));
        if (lost !== undefined && (this.switchedAt.get(from) ?? 0) <= lost && from.sent.size > before) this.unaware.add([...from.sent.keys()].at(-1)!);
    }
    async drain(to: End) {
        if (!to.online) return;
        const from = this.peer(to);
        to.box = to.box.filter((letter) => { const late = clock.now - letter.at > 7 * DAY; if (late) this.expired.add(letter.id); return !late; }); // the relay keeps a message for 7 days
        for (let guard = 0; to.box.length > 0 && guard < 2000; guard += 1) {
            const at = this.order === 'SHUFFLED' || this.order === 'OVERTAKING' && this.random.below(4) === 0 ? this.random.below(to.box.length) : 0;
            const letter = to.box[at];
            const answer = await this.watched(to, () => to.take(letter));
            if (answer !== 'held') to.box.splice(to.box.indexOf(letter), 1);
            if (answer === 'dropped') {
                to.markers.add(letter.id);
                const since = letter.at - (this.switchedAt.get(to) ?? Infinity);
                if (since >= 1 && since <= 10 * MINUTE && !this.unaware.has(letter.id)) this.asideAfterSwitch.push({ to, id: letter.id });
            }
            if (answer !== 'held') await from.delivered(letter, answer === 'taken');
            this.post(from); this.post(to);
            await this.answers();
            if (this.is(to, ['WEB', 'ANDROID']) && to.repairs.filter((time) => clock.now - time < HOUR).length > 3) this.overLimit += 1;
            if (answer === 'held' && (this.order === 'IN_ORDER' || this.random.below(10) < 7)) return;
        }
    }
    async ask(from: End) { if (from.online && (this.peer(from).online || this.away !== 'NO')) { await from.joined(); await this.answers(); this.post(from); } }
    async trouble(steps: number, losses: number) {
        let left = losses, long = this.away === 'NO' ? 0 : 2;
        for (let n = 0; n < steps; n += 1) {
            clock.now += [1_000, 5_000, 30_000, 4 * MINUTE, 6 * MINUTE, 20 * MINUTE, HOUR, 3 * HOUR][this.random.below(8)];
            const one = this.ends[this.random.below(2)], chance = this.random.below(100);
            if (chance < 40) await this.write(one);
            else if (chance < 50) one.online = !one.online;
            else if (chance < 57 && left > 0) {
                left -= 1;
                const who = this.options.onlyWebLoses ? this.ends.find((end) => end.rules === 'WEB')! : one;
                this.switchedAt.delete(who); this.lostAt.set(who, clock.now);
                await who.lose(who.rules === 'ANDROID' && !this.options.ordinary && this.random.below(10) < 6);
                await this.answers(); this.post(who);
            } else if (chance >= 57 && chance < 65) { await one.restart(); await this.answers(); this.post(one); }
            const waiting = long > 0 ? this.ends.find((end) => end.inTrouble()) : undefined;
            if (waiting && this.random.below(3) === 0) {
                // The contact is away for 8 to 30 days after a failure; this end goes on writing and trying to ask.
                long -= 1; this.absences += 1; const contact = this.peer(waiting); contact.online = false; waiting.online = true;
                for (let day = 8 + this.random.below(23); day > 0; day -= 1) { clock.now += DAY; if (this.random.below(3) === 0) await this.write(waiting); await this.drain(waiting); await this.ask(waiting); }
                contact.online = true;
            }
            for (const end of this.random.coin() ? this.ends : [...this.ends].reverse()) if (end.online) {
                if (this.random.coin()) { await this.drain(end); await this.ask(end); } else { await this.ask(end); await this.drain(end); }
            }
        }
        for (const end of this.ends) end.online = true;
    }
    async quiet(rounds = 40) {
        for (let n = 0; n < rounds; n += 1) {
            clock.now += [20_000, MINUTE, 3 * MINUTE, 6 * MINUTE, 30 * MINUTE][this.random.below(5)];
            for (const end of this.ends) { await this.drain(end); await this.ask(end); await this.drain(this.peer(end)); }
        }
    }
    async talk(rounds: number) { for (let n = 0; n < rounds; n += 1) for (const end of this.ends) { clock.now += MINUTE; await this.write(end); for (const each of this.ends) { await this.drain(each); await this.ask(each); } } }
    shared() { return this.a.session() !== undefined && this.a.session() === this.b.session(); }
    async result(): Promise<Result> {
        await this.begin();
        await this.trouble(40, 3); await this.quiet(20); await this.talk(5); await this.quiet(20); await this.talk(5); await this.quiet(20);
        for (let n = 0; n < (this.options.days ?? 0) * 4; n += 1) { clock.now += 6 * HOUR; await this.talk(1); }
        if (this.options.days) await this.quiet(20);
        const before = this.ends.map((end) => end.session()), asks = this.ends.map((end) => end.requests.length);
        await this.quiet(20);
        const switched = before.some((id, at) => id !== this.ends[at].session());
        await this.talk(3);
        const unseen = (from: End, only?: number) => { const seen = new Set(this.peer(from).seen()); return [...from.sent].slice(only ? -only : 0).filter(([, sent]) => !seen.has(sent.text)); };
        const sum = (count: (end: End) => number) => this.ends.reduce((total, end) => total + count(end), 0);
        const shared = this.shared(), asksAtEnd = asks.some((count, at) => count !== this.ends[at].requests.length);
        const now = sum((end) => Number(end.gaveUp())); clock.now += 8 * DAY; // and when the 7 days of any trouble that is still open are over
        return { shared, held: sum((end) => end.box.length), heldByNew: sum((end) => this.is(end, ['WEB', 'ANDROID']) ? end.box.length : 0), last: sum((end) => unseen(end, 3).length),
            twice: sum((end) => end.seen().length - new Set(end.seen()).size), lostSilently: sum((end) => unseen(end).filter(([id]) => !this.peer(end).markers.has(id) && !this.expired.has(id)).length),
            asideAfterSwitch: this.asideAfterSwitch.filter(({ to, id }) => { const sent = this.peer(to).sent.get(id); return this.is(to, ['WEB', 'ANDROID']) && sent !== undefined && !to.seen().includes(sent.text); }).length,
            switchesInQuiet: switched, asksAtEnd, gaveUp: now + sum((end) => Number(end.gaveUp())), notHandedOver: this.notHandedOver, absences: this.absences, overLimit: this.overLimit };
    }
}

const seeds = ((): number[] => {
    const [from, to] = (process.env.K3NCRYPT_STUCK_SEEDS ?? '1-6').split('-').map(Number);
    return Array.from({ length: to - from + 1 }, (_, n) => from + n);
})();
const report = process.env.K3NCRYPT_STUCK_REPORT;
const runs = async (rules: readonly [Rules, Rules], options: Options = {}): Promise<Array<{ run: string; result: Result }>> => {
    const results: Array<{ run: string; result: Result }> = [];
    for (const order of ORDERS) for (const seed of seeds) {
        benchBefore();
        const result = await new Run(order, seed, rules, options).result().catch((error: Error) => { if (!report) throw error; return undefined; });
        await closeAll(); jest.restoreAllMocks();
        if (result) results.push({ run: `${rules.join('-')} ${order} seed ${seed}`, result });
        if (report) appendFileSync(report, `${JSON.stringify({ rules: rules.join('-'), order, seed, options, result })}\n`);
    }
    return results;
};
const large = report !== undefined;
const none = (results: Array<{ run: string; result: Result }>, bad: (result: Result) => boolean) => { if (!large) expect(results.filter(({ result }) => bad(result))).toEqual([]); };
const stuck = (r: Result) => !r.shared || r.held > 0 || r.last > 0 || r.twice > 0 || r.lostSilently > 0 || r.asideAfterSwitch > 0 || r.switchesInQuiet || r.asksAtEnd || r.gaveUp > 0 || r.overLimit > 0;
const hurtsThisOne = (r: Result) => r.heldByNew > 0 || r.twice > 0 || r.asideAfterSwitch > 0 || r.overLimit > 0;
jest.setTimeout(large ? 6 * 3_600_000 : 300_000);

describe('two ends of one chat in random trouble', () => {
    afterEach(async () => { await closeAll(); jest.restoreAllMocks(); });
    it('two web clients always end on one session, show every message once or as a marker, and then stay quiet', async () =>
        none(await runs(['WEB', 'WEB']), stuck));
    it('a web client and an Android phone with the new rules do too', async () => {
        for (const pair of [['WEB', 'ANDROID'], ['ANDROID', 'WEB']] as const) none(await runs(pair), stuck);
        none(await runs(['WEB', 'ANDROID'], { ordinary: true }), stuck);
    });
    it('contacts that are away for 8 to 30 days: a chat that works never gives up', async () => {
        for (const pair of [['WEB', 'WEB'], ['WEB', 'ANDROID']] as const) for (const away of ['LONG', 'LOST'] as const)
            none(await runs(pair, { away }), (r) => r.gaveUp > 0 ? r.last === 0 || r.twice > 0 || r.asideAfterSwitch > 0 || r.overLimit > 0 : stuck(r));
    });
    /**
     * An older phone refuses a session start it did not ask for and holds it, with everything behind it, as it does today.
     * The table in the commit message says how often; it is the same with the web client's older rules.
     */
    it('with a contact on beta.56 or beta.55 the web client reads everything, whoever loses the session', async () => {
        for (const old of ['BETA56', 'BETA55'] as const) for (const onlyWebLoses of [true, false]) none(await runs(['WEB', old], { onlyWebLoses }), hurtsThisOne);
    });
});
