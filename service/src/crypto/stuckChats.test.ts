/**
 * K3-304: the cases of the three independent checks of the Android rules, against the real web conversation and real Olm.
 * The names (f, g, h, i) are those of the Android tests. Left out: what only a restored phone has (the web client has no
 * restore) and i2, i4, i6, which show accepted limits.
 */
import { REPAIR_ANSWER_WAIT_MS, emptyRepairState, senderKeyOfPreKeyWire, type SessionRepairState } from './sessionRepair';
import { ContactIdentityRegistry } from '../identity/contactIdentityRegistry';
import { addresses, benchBefore, clock, closeAll, DAY, HOUR, isStart, MINUTE, olm, other, pass, published, room, standard, webPair, wireOf, type Letter, type Signed, type WebEnd } from './stuckChats.harness';

jest.mock('../api/prekeys', () => ({
    publishVodozemacBundle: jest.fn(), fetchVodozemacBundle: jest.fn(), claimVodozemacOneTimeKey: jest.fn(), renewVodozemacBundle: jest.fn(),
    fetchAuthenticatedRoutingIdentity: jest.fn(), replenishAuthenticatedPrekeys: jest.fn(),
}));
jest.mock('../devices/bootstrap', () => ({
    bootstrapFirstDevice: jest.fn(async (_signer: unknown, input: { deviceId: string; deviceIdentityReference: string }) => ({
        accountIdentityReference: 'account-test', deviceId: input.deviceId, deviceIdentityReference: input.deviceIdentityReference, trustEpoch: 1,
    })),
}));
jest.setTimeout(60_000);

const WEEK = REPAIR_ANSWER_WAIT_MS;
let anna: WebEnd, bela: WebEnd;
beforeEach(async () => { benchBefore(); ({ anna, bela } = await webPair()); });
afterEach(async () => { await closeAll(); jest.restoreAllMocks(); });

const peerOf = (end: WebEnd): WebEnd => end === anna ? bela : anna;
const peer = (end: WebEnd) => ({ name: other(end.name), fingerprint: peerOf(end).fingerprint });
const loses = (end: WebEnd) => end.lose(peer(end));
const letters = (end: WebEnd): Letter[] => end.out.splice(0);
const wire = async (end: WebEnd, text: string): Promise<Letter> => { await end.write(text); return letters(end).at(-1)!; };
const want = (end: WebEnd) => end.setState({ ...end.state(), pendingSince: clock.now });
const last = (end: WebEnd): Signed => end.requests.at(-1)!;
const notice = (end: WebEnd) => end.notices.at(-1);
/** The contact joins; the request that leaves then, if one does. */
const asks = async (end: WebEnd): Promise<Signed | undefined> => { const before = end.requests.length; await end.joined(); return end.requests.length > before ? last(end) : undefined; };
const asksNow = async (end: WebEnd): Promise<Signed> => { want(end); const request = await asks(end); expect(request).toBeDefined(); return request!; };
let junkCount = 0;
/** A normal message nobody can open; the relay can make these up. */
const junk = (): Letter => {
    const ciphertext = Buffer.from(`${junkCount += 1}`.padStart(60, 'j')).toString('base64');
    return { relayId: `junk-${junkCount}`, id: 'junk', at: clock.now, envelope: { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1, olmMessage: JSON.stringify({ version: 1, message_type: 1, ciphertext }) } } };
};
const tries = async (end: WebEnd, letter: Letter): Promise<string> => {
    let answer = await end.take(letter);
    for (let n = 0; n < 2 && answer === 'held'; n += 1) answer = await end.take(letter);
    return answer;
};
const fails = async (end: WebEnd) => { expect(await tries(end, junk())).toBe('dropped'); };
const allowed = (end: WebEnd): boolean => (end.state().armedUntil ?? 0) > clock.now;
const givenUp = (end: WebEnd): boolean => notice(end) === 'needs-invitation';
const same = () => { expect(anna.session()).toBeDefined(); expect(anna.session()).toBe(bela.session()); };
const talk = async () => {
    for (const text of ['t1', 't2']) { await anna.write(`a ${text}`); await pass(anna, bela); await bela.write(`b ${text}`); await pass(bela, anna); }
    expect([bela.texts().slice(-2), anna.texts().slice(-2)]).toEqual([['a t1', 'a t2'], ['b t1', 'b t2']]);
};
/** Anna is on a session Bela does not know, and it is past its start messages: Bela answered on it and then lost all of that. */
const annaMovesOn = async () => {
    const before = new Map(bela.vault.values), shown = bela.received.length;
    await loses(anna);
    bela.setState({ ...emptyRepairState(), armedUntil: clock.now + MINUTE });
    await anna.write('lost'); await pass(anna, bela); await bela.write('back'); await pass(bela, anna);
    await bela.close();
    bela.vault.values = before; bela.received.length = shown; bela.history = [];
    await bela.open(peer(bela));
    expect(bela.session()).not.toBe(anna.session());
};

describe('the first check', () => {
    it('f1: a late old message does not make the answerer write on a session the asker lost', async () => {
        const late = await wire(anna, 'written before the loss');
        await loses(anna);
        expect(await bela.honour(await asksNow(anna).catch(() => last(anna)))).toBe(true);
        await pass(bela, anna); same();
        const fresh = bela.session();
        expect(await bela.take(late)).toBe('taken');
        expect(bela.session()).toBe(fresh);
        clock.now += MINUTE;
        expect(await anna.take(await wire(bela, 'can you read this?'))).toBe('taken');
    });

    it('f2: the second request inside five minutes is answered on the renewed session, also after a late old message', async () => {
        const late = await wire(anna, 'written before the loss');
        await loses(anna);
        anna.relaySays = () => false; // the request arrives, but this device is told it did not
        expect(await bela.honour(await asksNow(anna))).toBe(true);
        expect(letters(bela).length).toBeGreaterThan(0); // all lost
        const fresh = bela.session();
        expect(await bela.take(late)).toBe('taken');
        expect(bela.session()).toBe(fresh);
        clock.now += MINUTE;
        expect(await bela.honour(await asksNow(anna))).toBe(true);
        expect(bela.session()).toBe(fresh);
        const answers = letters(bela);
        expect(answers.length).toBeGreaterThan(0);
        for (const letter of answers) expect(await anna.take(letter)).toBe('taken');
        same();
    });

    it('f3: a made-up session start causes no request and no permission', async () => {
        const forged = olm.account.createAccount(), target = published.get(addresses.bela)!;
        const session = forged.createOutboundSession(standard(target.identity.curve25519), standard(target.oneTimeKeys[0].key));
        const letter = (olmMessage: string): Letter => ({ ...junk(), envelope: { version: 2, strategy: 'vodozemac-olm-v1', data: { version: 1, olmMessage } } });
        for (const text of [session.encrypt(new Uint8Array([1, 1, 120])), JSON.stringify({ version: 1, message_type: 0, ciphertext: Buffer.alloc(40).toString('base64') })]) {
            expect(isStart(letter(text))).toBe(true);
            expect(await tries(bela, letter(text))).toBe('dropped');
        }
        expect(bela.requests).toEqual([]);
        expect(bela.state()).toEqual(emptyRepairState());
    });

    it('point 4: a real start that is refused only for want of a request is a reason to ask; its message comes with the answer', async () => {
        const before = bela.session();
        await loses(anna);
        const start = await wire(anna, 'after the loss');
        const pinned = (JSON.parse(Buffer.from((await bela.chat.getContact())!.publicKey, 'base64url').toString()) as { curve25519: string }).curve25519;
        expect(senderKeyOfPreKeyWire(wireOf(start.envelope))).toBe(pinned);
        expect(await bela.take(start)).toBe('held');
        expect(bela.session()).toBe(before);
        expect(bela.requests).toHaveLength(1);
        expect(bela.state().windowOpenedAt).toBeUndefined();
        expect(await anna.honour(last(bela))).toBe(true);
        await pass(anna, bela);
        same();
        expect(bela.texts().filter((text) => text === 'after the loss')).toHaveLength(1);
        await talk();
    });

    it('f4: the permission ends seven days after the trouble began, however often this device asks', async () => {
        const began = clock.now;
        await fails(bela);
        for (let n = 0; n < 60; n += 1) { await bela.joined(); clock.now += 12 * HOUR; }
        expect(bela.state().armedUntil).toBe(began + WEEK);
        expect(givenUp(bela)).toBe(true);
    });

    it.each([['forward', 1], ['back', -2 * MINUTE]])('f5: at most three new sessions an hour, the clock moving %s', async (_name, step) => {
        await asksNow(bela);
        let adopted = 0;
        for (let n = 0; n < 6; n += 1) {
            await loses(anna);
            const before = bela.session();
            await bela.take(await wire(anna, `n${n}`));
            if (bela.session() !== before) adopted += 1;
            clock.now += step;
        }
        expect(adopted).toBe(3);
        expect(bela.texts().slice(1)).toEqual(['n0', 'n1', 'n2', 'n3', 'n4', 'n5']); // over the limit they are still shown
    });

    it('f6: a session kept after the clock was corrected can still be read', async () => {
        clock.now += 30 * DAY;
        for (let n = 0; n < 2; n += 1) { await loses(anna); expect(await bela.honour(await asksNow(anna))).toBe(true); await pass(bela, anna); clock.now += 6 * MINUTE; }
        clock.now -= 30 * DAY;
        const onCurrent = await wire(anna, 'sent on the current session');
        anna.setState(emptyRepairState()); bela.setState({ ...bela.state(), repairs: [] });
        await loses(anna);
        expect(await bela.honour(await asksNow(anna))).toBe(true);
        expect(await bela.take(onCurrent)).toBe('taken');
    });

    it('f7: a kept session is never current again after seven days', async () => {
        const old: Letter[] = [], next: Letter[] = [];
        for (let n = 0; n < 4; n += 1) old.push(await wire(anna, `old ${n}`));
        const oldId = bela.session(), began = clock.now;
        await loses(anna); expect(await bela.honour(await asksNow(anna))).toBe(true); await pass(bela, anna);
        for (let n = 0; n < 4; n += 1) next.push(await wire(anna, `new ${n}`));
        let latest = began;
        for (let n = 0; n < 4; n += 1) { clock.now += 6 * DAY; await bela.take(old[n]); if (bela.session() === oldId) latest = clock.now; clock.now += 6 * DAY; await bela.take(next[n]); }
        expect(latest - began).toBeLessThanOrEqual(7 * DAY);
    });

    it('f8: sessions over the limit do not push out a kept session with waiting messages', async () => {
        const waiting = await wire(anna, 'waiting on the first session');
        await asksNow(bela);
        bela.setState({ ...bela.state(), repairs: [clock.now, clock.now] });
        for (let n = 0; n < 3; n += 1) { await loses(anna); expect(await bela.take(await wire(anna, `s${n}`))).toBe('taken'); }
        expect(await bela.take(waiting)).toBe('taken');
    });

    it('f10: an unchecked contact gets nothing, and only reads on a kept session', async () => {
        await asksNow(bela);
        const kept = await wire(anna, 'kept'), old = bela.session();
        await loses(anna); const fresh = await wire(anna, 'fresh');
        await bela.chat.unverifyContact();
        expect(await bela.take(fresh)).toBe('held');
        expect(bela.session()).toBe(old);
        await bela.chat.verifyContact(true);
        expect(await bela.take(fresh)).toBe('taken');
        const current = bela.session();
        await bela.chat.unverifyContact();
        expect(await bela.take(kept)).toBe('taken');
        expect(bela.session()).toBe(current);
    });
});

describe('the second check', () => {
    it.each([8, 30])('g1: a contact that is back after %d days is asked', async (days) => {
        bela.contactHere = false;
        await fails(bela);
        clock.now += days * DAY;
        await fails(bela);
        expect(bela.requests).toEqual([]);
        clock.now += 6 * MINUTE;
        bela.contactHere = true;
        expect(await asks(bela)).toBeDefined();
        expect(givenUp(bela)).toBe(false);
    });

    it('g2: a chat that works does not say it needs an invitation', async () => {
        bela.contactHere = false;
        await fails(bela); clock.now += 8 * DAY;
        await talk();
        bela.contactHere = true;
        expect(await asks(bela)).toBeUndefined();
        expect(givenUp(bela)).toBe(false);
    });

    it('g3: what beta.55 or beta.56 stored is never a start of the 7 days', async () => {
        await bela.close();
        bela.vault.put('conversation-session-repair', { version: 1, requests: [clock.now - 30 * DAY], repairs: [], pendingSince: clock.now - 30 * DAY, armedUntil: clock.now - 23 * DAY });
        await bela.open(peer(bela));
        expect(bela.requests).toEqual([]);
        expect(givenUp(bela)).toBe(false);
        await fails(bela);
        expect(bela.requests).toHaveLength(1);
        expect(bela.state().troubleSince).toBe(clock.now);
    });

    it('g4: an answer is accepted when only the relay’s ok was late', async () => {
        bela.relaySays = () => undefined;
        const request = await asksNow(bela);
        expect(await anna.honour(request)).toBe(true);
        for (const letter of letters(anna)) expect(await bela.take(letter)).toBe('taken');
        same();
    });

    it('g5: made-up messages to one side keep its permission open for 7 days only', async () => {
        await fails(bela);
        const asked = clock.now;
        for (let n = 0; n < 20; n += 1) { clock.now += DAY; await fails(bela); await bela.joined(); expect(bela.state().armedUntil).toBe(asked + WEEK); }
        expect(givenUp(bela)).toBe(true);
    });

    it('g6: after crossed answers a second request is not answered on the session that came back', async () => {
        const fromAnna = await asksNow(anna), fromBela = await asksNow(bela);
        expect(await anna.honour(fromBela)).toBe(true); expect(await bela.honour(fromAnna)).toBe(true);
        const toBela = letters(anna), toAnna = letters(bela);
        for (const letter of toBela) expect(await bela.take(letter)).toBe('taken');
        for (const letter of toAnna) expect(await anna.take(letter)).toBe('taken');
        const late = await wire(anna, 'after crossing');
        expect(await bela.take(late)).toBe('taken');
        same();
        const back = bela.session();
        await loses(anna); clock.now += MINUTE;
        expect(await bela.honour(await asksNow(anna))).toBe(true);
        expect(bela.session()).not.toBe(back);
        for (const letter of letters(bela)) expect(await anna.take(letter)).toBe('taken');
        same();
        const fresh = bela.session();
        expect(await bela.take(late)).toBe('taken');
        expect(bela.session()).toBe(fresh);
    });

    it('g8: late messages on older answers never move this device after the contact asked', async () => {
        expect(await anna.honour(await asksNow(bela))).toBe(true); await pass(anna, bela);
        const late = [await wire(anna, 'l1'), await wire(anna, 'l2')];
        clock.now += 10 * MINUTE;
        await loses(anna);
        expect(await bela.honour(await asksNow(anna))).toBe(true);
        await bela.restart(peer(bela)); await pass(bela, anna);
        const fresh = bela.session();
        for (const letter of late.reverse()) { expect(await bela.take(letter)).toBe('taken'); expect(bela.session()).toBe(fresh); }
        expect(bela.texts().slice(-2)).toEqual(['l2', 'l1']);
    });

    it('h1: a message on the current session ends the state of a chat that gave up, and allows nothing new', async () => {
        await fails(bela);
        const asked = clock.now;
        clock.now = asked + WEEK;
        await bela.joined(); expect(givenUp(bela)).toBe(true);
        await fails(bela); await bela.joined(); expect(givenUp(bela)).toBe(true); // a failure does not end it
        expect(bela.state().armedUntil).toBe(asked + WEEK);
        expect(await bela.take(await wire(anna, 'still here'))).toBe('taken');
        expect(notice(bela)).toBeUndefined();
        expect(allowed(bela)).toBe(false);
        clock.now += 6 * MINUTE; await fails(bela);
        expect(bela.state().troubleSince).toBe(clock.now);
    });

    it('h2: a message on a kept session does not end it', async () => {
        const late = await wire(anna, 'late');
        await loses(anna);
        const oldStart = await wire(anna, 'old start'), next = await wire(anna, 'next');
        await fails(bela); const asked = clock.now;
        clock.now += 3 * DAY;
        expect(await bela.take(oldStart)).toBe('taken');
        clock.now += 6 * MINUTE; await fails(bela);
        clock.now = asked + WEEK; await bela.joined(); expect(givenUp(bela)).toBe(true);
        expect(await bela.take(late)).toBe('taken'); await bela.joined(); expect(givenUp(bela)).toBe(true);
        expect(await bela.take(next)).toBe('taken'); expect(notice(bela)).toBeUndefined();
    });

    it('h3: a chat that worked since the last failure ends the 7 days quietly; a failure after that message counts', async () => {
        await fails(bela); const asked = clock.now;
        clock.now += 3 * DAY; await bela.take(await wire(anna, 'works'));
        expect(bela.state()).toMatchObject({ armedUntil: asked + WEEK, troubleSince: asked, opened: true });
        const quiet = bela.state();
        clock.now = asked + WEEK; expect(await asks(bela)).toBeUndefined(); expect(givenUp(bela)).toBe(false); expect(allowed(bela)).toBe(false);
        bela.setState(quiet); clock.now = asked + 4 * DAY; await fails(bela);
        clock.now = asked + WEEK; await bela.joined(); expect(givenUp(bela)).toBe(true);
    });

    it('h4: a request that was clearly not handed over leaves no permission and no start', async () => {
        bela.relaySays = () => { expect(bela.state().troubleSince).toBe(clock.now); return false; };
        for (let day = 0; day <= 12; day += 1) {
            clock.now += DAY; await fails(bela);
            expect(bela.state().armedUntil).toBeUndefined(); expect(bela.state().troubleSince).toBeUndefined();
        }
        expect(bela.requests).toHaveLength(13); // three failures of one message ask once; only a join ends the pause
        bela.relaySays = () => true;
        await bela.joined(); const first = clock.now;
        clock.now += DAY; bela.relaySays = () => false; await bela.joined();
        expect(bela.state()).toMatchObject({ troubleSince: first, armedUntil: first + WEEK }); // an earlier one was handed over
    });

    it('h4: it also leaves an older permission as long as it was', async () => {
        expect(await anna.honour(await asksNow(bela))).toBe(true); await pass(anna, bela);
        const cut = bela.state().armedUntil!;
        expect(cut).toBe(clock.now + 5 * MINUTE);
        clock.now += 1; bela.setState({ ...bela.state(), requests: [] });
        bela.relaySays = () => { expect(bela.state().armedUntil).toBe(clock.now + WEEK); return false; };
        await asksNow(bela);
        expect(bela.state().armedUntil).toBe(cut);
    });

    it.each(['no answer in time', 'the tab closed'])('h5: %s counts as handed over', async (how) => {
        if (how === 'no answer in time') { bela.relaySays = () => undefined; await fails(bela); }
        else { // the store refuses everything from the moment the request left
            bela.relaySays = () => { bela.vault.beforeCommit = () => { throw new Error('closed'); }; return false; };
            expect(await bela.take(junk())).toBe('held');
            bela.vault.beforeCommit = undefined; bela.relaySays = () => true; await bela.restart(peer(bela));
        }
        const asked = clock.now;
        expect(bela.state()).toMatchObject({ troubleSince: asked, armedUntil: asked + WEEK });
        expect(await asks(bela)).toBeUndefined(); // the pause applies
        clock.now = asked + WEEK; await bela.joined(); expect(givenUp(bela)).toBe(true);
    });

    it('h6: answering the contact cuts this device’s own permission to 5 minutes, and never makes it longer again', async () => {
        await asksNow(bela); expect(bela.state().armedUntil).toBe(clock.now + WEEK);
        expect(await bela.honour(await asksNow(anna))).toBe(true);
        const end = bela.state().armedUntil;
        expect(end).toBe(clock.now + 5 * MINUTE);
        clock.now += 2 * MINUTE; anna.setState(emptyRepairState());
        expect(await bela.honour(await asksNow(anna))).toBe(true);
        expect(bela.state().armedUntil).toBe(end);
    });

    it('g7, h7: a contact whose check is taken back while its request is answered changes nothing, and the request is not used up', async () => {
        await loses(anna);
        const request = await asksNow(anna), before = bela.session(), state = bela.state();
        const { fetchVodozemacBundle } = jest.requireMock('../api/prekeys') as { fetchVodozemacBundle: jest.Mock };
        fetchVodozemacBundle.mockImplementationOnce(async (_room: string, _capability: string, address: string) => { await bela.chat.unverifyContact(); return structuredClone(published.get(address)!); });
        expect(await bela.honour(request)).toBe(false);
        expect(bela.session()).toBe(before); expect(bela.state()).toEqual(state);
        expect([...bela.vault.values.keys()].filter((key) => key.startsWith('session-repair-replay'))).toEqual([]);
        await bela.chat.verifyContact(true);
        expect(await bela.honour(request)).toBe(true);
    });

    it('point 11, the other way: a check taken back while a new session is adopted adopts nothing', async () => {
        await asksNow(bela); await loses(anna);
        const start = await wire(anna, 'fresh'), before = bela.session();
        const { fetchVodozemacBundle } = jest.requireMock('../api/prekeys') as { fetchVodozemacBundle: jest.Mock };
        fetchVodozemacBundle.mockImplementationOnce(async (_room: string, _capability: string, address: string) => { await bela.chat.unverifyContact(); return structuredClone(published.get(address)!); });
        expect(await bela.take(start)).toBe('held');
        expect(bela.session()).toBe(before);
        await bela.write('still works'); await pass(bela, anna); // its own session was never touched
    });
});

describe('the third check', () => {
    it('i1: requests that were refused one after the other leave no start and no permission', async () => {
        bela.relaySays = () => false;
        await fails(bela); await bela.joined(); await bela.joined();
        expect(bela.requests).toHaveLength(3); // no pause after a clear no, but the hourly limit
        expect(bela.state().troubleSince).toBeUndefined(); expect(bela.state().armedUntil).toBeUndefined();
    });

    it('i1: the pause runs while a request is on its way, so a second one cannot take its place', async () => {
        const answers: Array<(value: boolean) => void> = [];
        bela.relaySays = () => new Promise((done) => { answers.push(done); });
        want(bela);
        const joined = bela.joined();
        while (answers.length === 0) await new Promise((done) => setImmediate(done));
        void bela.joined(); await new Promise((done) => setTimeout(done, 20));
        expect(bela.requests).toHaveLength(1);
        bela.relaySays = () => false; answers[0](false); await joined; await bela.flush();
        expect(bela.state().troubleSince).toBeUndefined(); expect(bela.state().armedUntil).toBeUndefined();
    });

    it('i3: a late old message on the current session is noted, but never ends the repair', async () => {
        const late = await wire(anna, 'late');
        await annaMovesOn();
        expect(await tries(bela, await wire(anna, 'x1'))).toBe('dropped');
        const asked = clock.now;
        clock.now += DAY; expect(await bela.take(late)).toBe('taken');
        expect(bela.state()).toMatchObject({ opened: true, armedUntil: asked + WEEK });
        clock.now += DAY; expect(await asks(bela)).toBeDefined(); expect(bela.state().armedUntil).toBe(asked + WEEK);
        clock.now = asked + WEEK; expect(await asks(bela)).toBeUndefined(); expect(givenUp(bela)).toBe(false); expect(allowed(bela)).toBe(false);
        expect(await tries(bela, await wire(anna, 'x2'))).toBe('dropped');
        expect(await anna.honour(last(bela))).toBe(true); await pass(anna, bela);
        expect(bela.texts()).toContain('x2'); same();
    });

    it('i5: a chat that gave up heals when the person writes and the contact asks', async () => {
        await annaMovesOn();
        await tries(bela, await wire(anna, 'x1')); clock.now += 8 * DAY; await bela.joined();
        expect(givenUp(bela)).toBe(true);
        expect(await tries(anna, await wire(bela, 'hello?'))).toBe('dropped');
        expect(await bela.honour(last(anna))).toBe(true); await pass(bela, anna);
        expect(anna.texts().at(-1)).toBe('hello?');
        expect(notice(bela)).toBeUndefined();
        await talk(); same();
    });

    it('i7: the tab closed before a clear no: start and permission stay from that request, and a later one works', async () => {
        await annaMovesOn();
        bela.relaySays = () => { bela.vault.beforeCommit = () => { throw new Error('closed'); }; return false; };
        await bela.take(await wire(anna, 'x1')); const asked = clock.now;
        bela.vault.beforeCommit = undefined; await bela.restart(peer(bela));
        clock.now += 6 * MINUTE; bela.relaySays = () => false; expect(await asks(bela)).toBeDefined();
        expect(bela.state()).toMatchObject({ troubleSince: asked, armedUntil: asked + WEEK });
        clock.now += DAY; bela.relaySays = () => true;
        expect(await anna.honour((await asks(bela))!)).toBe(true); await pass(anna, bela);
        expect(bela.texts()).toContain('x1'); same();
    });

    it('i8: a failure without a request opens 5 minutes at most and is never a start', async () => {
        bela.contactHere = false; await loses(anna);
        for (let n = 0; n < 12; n += 1) {
            clock.now += 7 * HOUR; await fails(bela);
            expect(bela.state().troubleSince).toBeUndefined(); expect(bela.state().armedUntil).toBeUndefined();
        }
        const start = await wire(anna, 'too late'), before = bela.session();
        clock.now += 5 * MINUTE + 1;
        expect(await bela.take(start)).toBe('held'); expect(bela.session()).toBe(before);
        await fails(bela); expect(await bela.take(start)).toBe('taken'); same();
    });
});

describe('answers and kept sessions', () => {
    it('point 2: an old message does not use up the permission, and the answer still arrives', async () => {
        await loses(anna);
        const old = await wire(anna, 'an old start');
        await loses(anna);
        const request = await asksNow(bela); const end = bela.state().armedUntil;
        expect(await bela.take(old)).toBe('taken');
        expect(bela.state().armedUntil).toBe(end);
        await anna.write('unread'); letters(anna);
        expect(await anna.honour(request)).toBe(true); await pass(anna, bela);
        same(); expect(bela.state().armedUntil).toBe(clock.now + 5 * MINUTE); await talk();
    });

    it('point 5: over the limit the answer is only kept; it comes back when the hour is over', async () => {
        const request = await asksNow(bela), before = bela.session();
        bela.setState({ ...bela.state(), repairs: [clock.now - 1, clock.now - 1, clock.now - 1] });
        expect(await anna.honour(request)).toBe(true); await pass(anna, bela);
        expect(bela.session()).toBe(before);
        expect(await bela.take(await wire(anna, 'read at once'))).toBe('taken'); expect(bela.texts().at(-1)).toBe('read at once');
        clock.now += HOUR;
        expect(await bela.take(await wire(anna, 'an hour later'))).toBe('taken');
        same(); expect(bela.state().pendingSince).toBeUndefined(); await talk();
    });

    it('point 6: crossed answers end on one session, in either order, also when both sides restart', async () => {
        for (const restart of [false, true]) {
            const fromAnna = await asksNow(anna), fromBela = await asksNow(bela);
            expect(await anna.honour(fromBela)).toBe(true); expect(await bela.honour(fromAnna)).toBe(true);
            if (restart) { await anna.restart(peer(anna)); await bela.restart(peer(bela)); }
            await pass(anna, bela); await pass(bela, anna);
            await talk(); await talk(); same();
            clock.now += 2 * HOUR;
        }
    });

    it('an old message right after an answer does not take the place of the answer', async () => {
        await loses(anna); const old = await wire(anna, 'an old start');
        await loses(anna); await anna.write('unread'); letters(anna);
        expect(await anna.honour(await asksNow(bela))).toBe(true); await pass(anna, bela);
        const answer = bela.session();
        expect(await bela.take(old)).toBe('taken');
        expect(bela.session()).toBe(answer); expect(bela.texts()).toContain('an old start');
    });

    it('point 10, not on a session that never came from an answer: a request right after an old start gets a new session', async () => {
        await asksNow(bela); await loses(anna);
        expect(await bela.take(await wire(anna, 'an old start'))).toBe('taken');
        const current = bela.session();
        await loses(anna);
        expect(await bela.honour(await asksNow(anna))).toBe(true);
        expect(bela.session()).not.toBe(current); await pass(bela, anna); same(); await talk();
    });

    it('point 10, on the session of an answer: a second request within 5 minutes is answered on it, later on a new one', async () => {
        await loses(anna);
        expect(await bela.honour(await asksNow(anna))).toBe(true); const answer = bela.session(); letters(bela);
        clock.now += MINUTE; anna.setState(emptyRepairState());
        expect(await bela.honour(await asksNow(anna))).toBe(true); expect(bela.session()).toBe(answer); letters(bela);
        clock.now += 5 * MINUTE; anna.setState(emptyRepairState());
        expect(await bela.honour(await asksNow(anna))).toBe(true); expect(bela.session()).not.toBe(answer);
        await pass(bela, anna); same(); await talk();
    });

    it('a first session that starts with a message already shown is still there after the chat is opened again', async () => {
        expect(await bela.take(await wire(anna, 'shown before'))).toBe('taken'); // the receipt is lost, so Anna sends it again
        anna.vault.put('modern-outbox', anna.vault.json<object[]>('modern-outbox')!.map((item) => ({ ...item, relayId: undefined, encryptAgain: true })));
        await loses(anna); await anna.chat.retryPending(); await anna.flush();
        const again = letters(anna).at(-1)!; expect(isStart(again)).toBe(true);
        await loses(bela); expect(await bela.take(again)).toBe('taken');
        await bela.restart(peer(bela)); same();
        expect(bela.texts().filter((text) => text === 'shown before')).toHaveLength(1);
        await talk();
    });

    it('a changed key takes the kept sessions of the old one with it', async () => {
        expect(await anna.honour(await asksNow(bela))).toBe(true); await pass(anna, bela);
        expect(bela.vault.json('vodozemac-session-archive-v1')).toHaveLength(1);
        await new ContactIdentityRegistry(bela.vault).observe(addresses.anna, { identityId: 'K3 NEW', algorithm: 'Olm-Curve25519+Ed25519', publicKey: new Uint8Array(32), verification: 'unverified' });
        await bela.chat.acceptChangedIdentity();
        expect(bela.vault.json('vodozemac-session-archive-v1')).toBeUndefined();
        expect(bela.vault.json('conversation-session-repair')).toBeUndefined();
    });
});

describe('a request that was handed over is not repeated without a reason (beta.55 drops its session for every one)', () => {
    it('the next one goes out a day later', async () => {
        await asksNow(anna);
        for (const wait of [6 * MINUTE, HOUR, 22 * HOUR]) { clock.now += wait; expect(await asks(anna)).toBeUndefined(); }
        clock.now += HOUR;
        expect(await asks(anna)).toBeDefined();
    });
    it('after a new failure five minutes are enough; what fails before that was on its way', async () => {
        await asksNow(anna); await fails(anna);
        clock.now += 6 * MINUTE;
        expect(await asks(anna)).toBeUndefined();
        await fails(anna);
        expect(anna.requests).toHaveLength(2);
    });
    it('a message on a kept session is a reason: the contact still writes on the old one', async () => {
        const late = await wire(bela, 'late');
        await asksNow(bela); await anna.honour(last(bela)); letters(anna);
        await asksNow(anna);
        expect(anna.state().lastAsked?.handedOver).toBe(true);
        clock.now += 6 * MINUTE;
        expect(await tries(anna, late)).toBe('taken');
        expect(await asks(anna)).toBeDefined();
    });
    it('so is a session start that is allowed but cannot be opened', async () => {
        await loses(bela);
        const start = await wire(bela, 'start');
        await asksNow(anna);
        expect(await tries(anna, start)).toBe('taken');
        await loses(anna); await wire(anna, 'on another session');
        await asksNow(anna);
        const again = await wire(bela, 'on the lost session');
        expect(isStart(again)).toBe(true);
        clock.now += 6 * MINUTE;
        expect(await tries(anna, again)).toBe('dropped');
        expect(anna.requests).toHaveLength(3);
    });
    it('a request made while the clock was ahead does not stop the next ones when the clock is right again', async () => {
        clock.now += 30 * DAY; await fails(bela); expect(bela.requests).toHaveLength(1);
        clock.now -= 30 * DAY;
        for (let day = 0; day < 6; day += 1) { clock.now += DAY; await fails(bela); await bela.joined(); }
        expect(bela.requests.length).toBeGreaterThan(1);
        expect(bela.state().lastAsked!.at).toBeLessThanOrEqual(clock.now);
    });
    it('without a sure yes the pause stays five minutes, also when the tab closed before the answer', async () => {
        anna.relaySays = () => undefined; await asksNow(anna);
        clock.now += 6 * MINUTE; expect(await asks(anna)).toBeDefined();
        anna.relaySays = () => new Promise(() => undefined);
        clock.now += 6 * MINUTE; want(anna); void anna.chat.verifyContact(true);
        for (let n = 0; n < 20; n += 1) await new Promise((done) => setImmediate(done));
        expect(anna.requests).toHaveLength(3); expect(anna.state().lastAsked?.handedOver).toBeUndefined();
    });
});

describe('the tab closes between two writes', () => {
    /** Runs `work` once for each commit it makes, stopping the tab before or right after that commit, then opens the chat again. */
    const stopEverywhere = async (end: WebEnd, work: () => Promise<unknown>, done: () => Promise<void>) => {
        const start = new Map(end.vault.values), keys = new Map(published), received = [...end.received], history = [...end.history];
        let stops = 0;
        for (const when of ['beforeCommit', 'afterCommit'] as const) for (let at = 0; at < 30; at += 1) {
            await end.close();
            keys.forEach((bundle, address) => published.set(address, bundle)); // the relay's keys belong to these stores
            end.vault.values = new Map(start); end.received.splice(0, end.received.length, ...received); end.history = [...history]; end.out.length = 0;
            await end.open(peer(end));
            let seen = 0, stopped = false;
            end.vault[when] = () => { if (stopped || seen++ === at) { stopped = true; throw new Error('closed'); } };
            await work().catch(() => undefined);
            end.vault[when] = undefined;
            if (!stopped) break;
            stops += 1;
            await end.restart(peer(end));
            // What is stored fits together: the session, its id, and the kept ones.
            expect(end.session()).toBeDefined();
            await done();
        }
        return stops;
    };

    it('while a new session is adopted', async () => {
        await asksNow(bela); await loses(anna);
        const start = await wire(anna, 'fresh');
        expect(await stopEverywhere(bela, () => bela.take(start), async () => {
            await bela.take(start);
            same(); expect(bela.texts().filter((text) => text === 'fresh').length).toBeLessThanOrEqual(1);
            expect(bela.vault.json<unknown[]>('vodozemac-session-archive-v1')).toHaveLength(1);
            expect(bela.state().repairs).toHaveLength(1);
        })).toBeGreaterThanOrEqual(2);
    });

    it('while a request is answered', async () => {
        await bela.write('not received'); letters(bela);
        await loses(anna);
        const request = await asksNow(anna), before = new Map(anna.vault.values), shown = [...anna.received];
        expect(await stopEverywhere(bela, () => bela.honour(request), async () => {
            await bela.honour(request); // a no-op when the first one was stored
            expect(bela.state().repairs).toHaveLength(1);
            await bela.chat.retryPending(); await bela.flush();
            await anna.close(); anna.vault.values = new Map(before); anna.received.splice(0, anna.received.length, ...shown); await anna.open(peer(anna));
            await pass(bela, anna);
            same(); expect(anna.texts().filter((text) => text === 'not received')).toHaveLength(1);
        })).toBeGreaterThanOrEqual(2);
    });

    it('while a kept session comes back', async () => {
        const fromAnna = await asksNow(anna), fromBela = await asksNow(bela);
        await anna.honour(fromBela); await bela.honour(fromAnna);
        await pass(anna, bela); await pass(bela, anna);
        const back = await wire(anna, 'on the other one');
        expect(bela.session()).not.toBe(anna.session());
        expect(await stopEverywhere(bela, () => bela.take(back), async () => {
            await bela.take(back); same();
            expect(bela.texts().filter((text) => text === 'on the other one').length).toBeLessThanOrEqual(1);
        })).toBeGreaterThanOrEqual(2);
    });
});

it('a state of the older web client is read as it is, and the new fields survive a round trip', async () => {
    const state: SessionRepairState = { version: 1, requests: [1], repairs: [], armedUntil: 5, pendingSince: 2, troubleSince: 3, opened: true, origin: { answeredAt: 0, keptSince: 1, askedAt: 2 } };
    bela.setState(state); expect(bela.state()).toEqual(state);
});
