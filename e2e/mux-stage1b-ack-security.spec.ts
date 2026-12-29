import { MongoClient } from 'mongodb';
import { randomUUID } from 'crypto';
import { test, expect, type Page, type WebSocketRoute } from '@playwright/test';
import { connectedPair, create, invite } from './usabilityHelpers';

type Route = { roomId: string; localRoutingAddress: string; peerRoutingAddress: string };
type MailboxRow = { id: string; channel: string; mailbox: string; sender: string; state: string; claimId?: string; claimedUntil?: Date };
const passphrase = 'alpha-family-existing-account-2026';

const bindings = async (page: Page): Promise<Route[]> => page.evaluate(() =>
  (globalThis as typeof globalThis & { __K3NCRYPT_MUX_ROOM_BINDINGS__?: () => Route[] }).__K3NCRYPT_MUX_ROOM_BINDINGS__?.() ?? []);
const muxSnapshot = async (page: Page) => page.evaluate(() =>
  (globalThis as typeof globalThis & { __K3NCRYPT_MUX_SNAPSHOT__?: () => { authenticated: boolean; roomSubscriptionCount: number } }).__K3NCRYPT_MUX_SNAPSHOT__?.());
const activeTransport = async (page: Page): Promise<string | undefined> => page.evaluate(() =>
  (globalThis as typeof globalThis & { __K3NCRYPT_ACTIVE_ROOM_TRANSPORT__?: () => string | undefined }).__K3NCRYPT_ACTIVE_ROOM_TRANSPORT__?.());
const replay = async (page: Page, roomId: string): Promise<void> => page.evaluate(async id => {
  await (globalThis as typeof globalThis & { __K3NCRYPT_MUX_REPLAY_ROOM__?: (roomId: string) => Promise<void> }).__K3NCRYPT_MUX_REPLAY_ROOM__?.(id);
}, roomId);
// 'Sent': the relay stored the message. 'Delivered': the relay took the recipient's ACK. A forged ACK must leave it at 'Sent'.
const sendQueued = async (sender: Page, text: string): Promise<void> => {
  await sender.locator('.chat-footer input[type=text], .chat-footer textarea').fill(text);
  await sender.locator('.chat-footer').getByRole('button', { name: 'Send message' }).click();
  await expect(delivery(sender, text)).toHaveText('Sent', { timeout: 30_000 });
};
const delivery = (sender: Page, text: string) => sender.locator('.message.sent').filter({ hasText: text }).locator('.message-delivery-details summary');
const sendAndConfirm = async (sender: Page, text: string): Promise<void> => {
  await sender.locator('.chat-footer input[type=text], .chat-footer textarea').fill(text);
  await sender.locator('.chat-footer').getByRole('button', { name: 'Send message' }).click();
  await expect(delivery(sender, text)).toHaveText('Delivered', { timeout: 30_000 });
};

/** What this page really puts on the wire: its Socket.IO ACK packets, and a way to put raw packets there. */
type Wire = { acks: { raw: string; body: Record<string, unknown> }[]; inject: (raw: string) => void };
const tapWire = async (page: Page): Promise<Wire> => {
  let server: WebSocketRoute | undefined;
  const wire: Wire = { acks: [], inject: (raw) => { if (!server) throw new Error('No live connection to write to.'); server.send(raw); } };
  await page.routeWebSocket(/\/socket\.io\//, (ws) => {
    const live = ws.connectToServer(); server = live;
    ws.onMessage((message) => {
      const ack = typeof message === 'string' ? /^43\d+(\[.*\])$/s.exec(message) : null;
      if (ack) { const [body] = JSON.parse(ack[1]) as [Record<string, unknown>?]; if (body) wire.acks.push({ raw: message as string, body }); }
      live.send(message);
    });
    live.onMessage((message) => ws.send(message));
  });
  return wire;
};
/** Long enough for the relay to act on a packet it already has. */
const relaySettles = () => new Promise(resolve => setTimeout(resolve, 1_000));

const installAckPolicy = async (page: Page, mode: string): Promise<void> => page.evaluate(nextMode => {
  type Held = { response: Record<string, unknown>; acknowledge?: (response: Record<string, unknown>) => void };
  const target = globalThis as typeof globalThis & {
    __K3NCRYPT_TEST_ONLY_MUX_ACK_STATE__?: { mode: string; hits: number; held: Held[] };
    __K3NCRYPT_TEST_ONLY_MUX_ACK_INTERCEPTOR__?: (response: Record<string, unknown>, acknowledge?: (response: Record<string, unknown>) => void) => boolean;
  };
  const state = target.__K3NCRYPT_TEST_ONLY_MUX_ACK_STATE__ ??= { mode: 'pass', hits: 0, held: [] };
  state.mode = nextMode; state.hits = 0;
  target.__K3NCRYPT_TEST_ONLY_MUX_ACK_INTERCEPTOR__ = (response, acknowledge) => {
    if (state.mode === 'pass') return false;
    state.hits += 1;
    if (state.mode === 'hold') { state.held.push({ response: { ...response }, acknowledge }); return true; }
    const mode = state.mode;
    const invalid = { ...response };
    if (mode === 'wrong-room' || mode === 'wrong-terminal-room') invalid.roomId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    if (mode === 'wrong-id') invalid.id = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    if (mode === 'wrong-claim') invalid.claimId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    if (mode === 'wrong-generation') invalid.connectionGeneration = 'old-socket-generation';
    if (mode === 'wrong-nonce') invalid.subscriptionNonce = 'replayed-subscription-context';
    if (mode === 'wrong-terminal-room') { invalid.outcome = 'permanent-rejection'; invalid.reasonClass = 'unsupported-message'; }
    acknowledge?.(invalid);
    return true;
  };
}, mode);

const heldClaims = async (page: Page): Promise<string[]> => page.evaluate(() =>
  (globalThis as typeof globalThis & { __K3NCRYPT_TEST_ONLY_MUX_ACK_STATE__?: { held: Array<{ response: Record<string, unknown> }> } }).__K3NCRYPT_TEST_ONLY_MUX_ACK_STATE__?.held.map(item => String(item.response.claimId)) ?? []);
const heldResponse = async (page: Page, claimId: string): Promise<Record<string, unknown>> => page.evaluate((id) =>
  (globalThis as typeof globalThis & { __K3NCRYPT_TEST_ONLY_MUX_ACK_STATE__?: { held: Array<{ response: Record<string, unknown> }> } }).__K3NCRYPT_TEST_ONLY_MUX_ACK_STATE__!.held.find(item => item.response.claimId === id)!.response, claimId);
const ackHits = async (page: Page): Promise<number> => page.evaluate(() =>
  (globalThis as typeof globalThis & { __K3NCRYPT_TEST_ONLY_MUX_ACK_STATE__?: { hits: number } }).__K3NCRYPT_TEST_ONLY_MUX_ACK_STATE__?.hits ?? 0);
const releaseHeldClaim = async (page: Page, claimId: string): Promise<void> => page.evaluate((id) => {
  const state = (globalThis as typeof globalThis & { __K3NCRYPT_TEST_ONLY_MUX_ACK_STATE__?: { held: Array<{ response: Record<string, unknown>; acknowledge?: (response: Record<string, unknown>) => void }> } }).__K3NCRYPT_TEST_ONLY_MUX_ACK_STATE__;
  const held = state?.held.find(item => item.response.claimId === id);
  if (!held?.acknowledge) throw new Error('This claim is not held.');
  held.acknowledge(held.response);
}, claimId);

test.use({ actionTimeout: 30_000 });
test('real Socket.IO/Mongo Mux ACK and claim attacks cannot mutate unrelated delivery state', async ({ browser }) => {
  test.skip(process.env.PLAYWRIGHT_MUX_ACK_GATE !== 'true', 'Requires the isolated real-Mongo Stage 1B ACK gate.');
  if (process.env.PLAYWRIGHT_DURABLE_ROUTING !== 'true') throw new Error('Requires the production routing mode (PLAYWRIGHT_DURABLE_ROUTING=true).');
  test.setTimeout(360_000);
  const mongoUri = process.env.PLAYWRIGHT_MONGO_URI;
  const mongoDbName = process.env.PLAYWRIGHT_MONGO_DB_NAME;
  if (!mongoUri || !mongoDbName || !/^k3ncrypt_playwright_[a-zA-Z0-9_-]+$/.test(mongoDbName)) throw new Error('An explicitly disposable loopback Mongo test database is required.');
  const mongo = new MongoClient(mongoUri);
  await mongo.connect();
  const database = mongo.db(mongoDbName);
  const offline = database.collection<MailboxRow>('offline_messages');
  const { a, b, alice, bob } = await connectedPair(browser, true);
  const c = await browser.newContext({ permissions: ['microphone', 'camera'] });
  await c.addInitScript(() => { (globalThis as typeof globalThis & { __K3NCRYPT_TEST_ONLY_DIAGNOSTICS__?: boolean }).__K3NCRYPT_TEST_ONLY_DIAGNOSTICS__ = true; });
  const carol = await c.newPage();
  try {
    await sendAndConfirm(bob, 'Warm Bob to Alice for ACK gate');
    await expect(alice.locator('.message-text').filter({ hasText: 'Warm Bob to Alice for ACK gate' })).toBeVisible();
    await expect(delivery(bob, 'Warm Bob to Alice for ACK gate')).toHaveText('Delivered', { timeout: 30_000 });
    const invitation = await invite(alice);
    await create(carol, 'Carol');
    await carol.locator('.new-conversation').click();
    await carol.getByRole('button', { name: 'I have an invitation' }).click();
    await carol.locator('#channel-hash').fill(invitation);
    await carol.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(alice.locator('.chat-header')).toContainText('Carol', { timeout: 30_000 });
    await expect(carol.locator('.chat-header')).toContainText('Alice', { timeout: 30_000 });
    for (const page of [alice, carol]) {
      await page.getByRole('button', { name: 'Open settings' }).click();
      await page.getByRole('button', { name: /^Security Your security number/ }).click();
      await page.getByRole('button', { name: 'No', exact: true }).click(); await page.getByRole('button', { name: 'No, we’ll call', exact: true }).click();
      await page.getByRole('button', { name: 'They match', exact: true }).click();
      await page.getByRole('button', { name: 'Back to chat', exact: true }).click();
    }
    await alice.locator('.chat-footer input[type=text], .chat-footer textarea').fill('Warm Alice to Carol for ACK gate');
    await alice.locator('.chat-footer').getByRole('button', { name: 'Send message' }).click();
    await expect(delivery(alice, 'Warm Alice to Carol for ACK gate')).toHaveText('Delivered', { timeout: 30_000 });
    await carol.locator('.chat-footer input[type=text], .chat-footer textarea').fill('Warm Carol to Alice for ACK gate');
    await carol.locator('.chat-footer').getByRole('button', { name: 'Send message' }).click();
    await expect(delivery(carol, 'Warm Carol to Alice for ACK gate')).toHaveText('Delivered', { timeout: 30_000 });
    const aliceWire = await tapWire(alice); const carolWire = await tapWire(carol);
    await bob.reload();
    await bob.getByRole('button', { name: 'Unlock this device', exact: true }).click();
    await bob.locator('input[type=password]').fill(passphrase);
    await bob.getByRole('button', { name: 'Unlock account', exact: true }).click();
    await expect(bob.locator('.chat-header')).toBeVisible();
    await carol.reload();
    await carol.getByRole('button', { name: 'Unlock this device', exact: true }).click();
    await carol.locator('input[type=password]').fill(passphrase);
    await carol.getByRole('button', { name: 'Unlock account', exact: true }).click();
    await expect(carol.locator('.chat-header')).toBeVisible();
    await alice.reload();
    await alice.getByRole('button', { name: 'Unlock this device', exact: true }).click();
    await alice.locator('input[type=password]').fill(passphrase);
    await alice.getByRole('button', { name: 'Unlock account', exact: true }).click();
    await expect(alice.locator('.chat-header')).toBeVisible();
    await expect.poll(async () => (await bindings(alice)).length, { timeout: 30_000 }).toBe(2);
    await expect.poll(() => activeTransport(alice), { timeout: 30_000 }).toBe('multiplexed');
    await expect.poll(() => activeTransport(bob), { timeout: 30_000 }).toBe('multiplexed');
    await expect.poll(() => activeTransport(carol), { timeout: 30_000 }).toBe('multiplexed');
    // A room is listed before it has joined; its own address is known only then.
    for (const [page, rooms] of [[alice, 2], [bob, 1], [carol, 1]] as const) await expect.poll(() => muxSnapshot(page), { timeout: 30_000 }).toMatchObject({ authenticated: true, roomSubscriptionCount: rooms });
    const aRoutes = await bindings(alice); const bRoutes = await bindings(bob);
    const bobRoom = bRoutes.find(route => aRoutes.some(peer => peer.roomId === route.roomId && peer.localRoutingAddress === route.peerRoutingAddress && peer.peerRoutingAddress === route.localRoutingAddress));
    expect(bobRoom).toBeDefined();
    const aliceRoom = aRoutes.find(route => route.roomId === bobRoom!.roomId)!;
    const mailbox = { channel: aliceRoom.roomId, mailbox: aliceRoom.localRoutingAddress, sender: bobRoom!.localRoutingAddress, state: 'active' };
    const claimedRow = async (startedAt: number): Promise<MailboxRow & { claimId: string }> => {
      let row: MailboxRow | null = null;
      await expect.poll(async () => {
        row = await offline.findOne({ ...mailbox, timestamp: { $gte: startedAt } }, { sort: { timestamp: -1 } });
        return row?.claimId;
      }, { timeout: 30_000 }).toBeTruthy();
      return row as unknown as MailboxRow & { claimId: string };
    };
    /** Messages the apps send by themselves (names after a reload) would take the forged answer instead of the probe. */
    const mailboxEmpty = async (): Promise<void> => {
      let emptySince = 0;
      await expect.poll(async () => {
        if (await offline.countDocuments({ channel: mailbox.channel, mailbox: mailbox.mailbox }) > 0) emptySince = 0; else emptySince ||= Date.now();
        return emptySince > 0 && Date.now() - emptySince >= 1_500;
      }, { timeout: 45_000 }).toBe(true);
    };
    const currentClaim = async (id: string): Promise<string | undefined> => (await offline.findOne({ id }))?.claimId;
    const expireClaim = async (id: string, claimId: string): Promise<void> => {
      expect((await offline.updateOne({ id, claimId, state: 'active' }, { $set: { claimedUntil: new Date(Date.now() - 1) } })).matchedCount).toBe(1);
    };
    const expectHeld = (claimId: string) => expect.poll(async () => (await heldClaims(alice)).includes(claimId), { timeout: 30_000 }).toBe(true);
    /** The relay had time to act on the attack: the message is still waiting under the same claim, and Bob is told nothing. */
    const expectRefused = async (id: string, claimId: string, text: string): Promise<void> => {
      await relaySettles();
      expect(await offline.findOne({ id })).toMatchObject({ state: 'active', claimId });
      await expect(delivery(bob, text)).toHaveText('Sent');
    };
    const expectDelivered = async (id: string, text: string): Promise<void> => {
      await expect(delivery(bob, text)).toHaveText('Delivered', { timeout: 30_000 });
      await expect.poll(() => offline.findOne({ id }), { timeout: 10_000 }).toBeNull();
    };
    const holdNext = async (label: string): Promise<{ text: string; id: string; claimId: string }> => {
      const text = `${label} ${randomUUID()}`;
      await mailboxEmpty();
      await installAckPolicy(alice, 'hold');
      const startedAt = Date.now(); await sendQueued(bob, text);
      const { id, claimId } = await claimedRow(startedAt);
      await expectHeld(claimId);
      return { text, id, claimId };
    };
    const onWire = (match: Record<string, unknown>) => aliceWire.acks.filter(({ body }) => Object.entries(match).every(([key, value]) => body[key] === value));
    await installAckPolicy(alice, 'pass');

    // A1–A3, A10 and the two stale contexts: one field of the real ACK is wrong, everything else is right.
    for (const [label, mode, forged] of [
      ['A1', 'wrong-room', { roomId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' }], ['A2', 'wrong-id', { id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' }],
      ['A3', 'wrong-claim', { claimId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' }],
      ['A10', 'wrong-terminal-room', { roomId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', outcome: 'permanent-rejection' }],
      ['generation', 'wrong-generation', { connectionGeneration: 'old-socket-generation' }], ['nonce', 'wrong-nonce', { subscriptionNonce: 'replayed-subscription-context' }],
    ] as const) {
      const text = `${label} room-bound ACK probe ${randomUUID()}`;
      await mailboxEmpty();
      await installAckPolicy(alice, mode);
      const startedAt = Date.now(); const seen = aliceWire.acks.length;
      await sendQueued(bob, text);
      const { id, claimId } = await claimedRow(startedAt);
      await expect.poll(() => ackHits(alice), { timeout: 30_000 }).toBeGreaterThan(0);
      // The forged ACK for this very message left Alice's browser.
      const target = { ...(mode === 'wrong-id' ? {} : { id }), ...(mode === 'wrong-claim' ? {} : { claimId }), ...forged };
      await expect.poll(() => onWire(target).filter((ack) => aliceWire.acks.indexOf(ack) >= seen).length, { timeout: 10_000 }).toBeGreaterThan(0);
      await expectRefused(id, claimId, text);
      await installAckPolicy(alice, 'pass');
      await expireClaim(id, claimId);
      await replay(alice, aliceRoom.roomId);
      await expectDelivered(id, text);
      console.log('ACK_ATTACK', label, 'refused');
    }

    // A4: another relay worker takes the message over while the relay still waits for claim A's answer. The answer is
    // valid in every field the socket knows; only the stored claim can refuse it.
    const takenOver = await holdNext('A4 taken-over claim');
    const claimOfOther = randomUUID();
    expect((await offline.updateOne({ id: takenOver.id, claimId: takenOver.claimId }, { $set: { claimId: claimOfOther, claimedUntil: new Date(Date.now() + 30_000) } })).modifiedCount).toBe(1);
    await releaseHeldClaim(alice, takenOver.claimId);
    await expect.poll(() => onWire({ id: takenOver.id, claimId: takenOver.claimId, outcome: 'accepted' }).length).toBe(1);
    await expectRefused(takenOver.id, claimOfOther, takenOver.text);
    await installAckPolicy(alice, 'pass');
    await expireClaim(takenOver.id, claimOfOther);
    await replay(alice, aliceRoom.roomId);
    await expectDelivered(takenOver.id, takenOver.text);
    console.log('ACK_ATTACK', 'A4 taken-over claim', 'refused');

    // A4, late: the relay gave up on claim A and sent the message again as claim B. A's answer comes after that.
    const late = await holdNext('A4 replaced-claim');
    await expireClaim(late.id, late.claimId);
    await replay(alice, aliceRoom.roomId);
    await expect.poll(() => currentClaim(late.id), { timeout: 25_000 }).not.toBe(late.claimId);
    const claimB = (await currentClaim(late.id))!;
    expect(claimB).toBeTruthy();
    await expectHeld(claimB);
    await releaseHeldClaim(alice, late.claimId);
    await expect.poll(() => onWire({ id: late.id, claimId: late.claimId, outcome: 'accepted' }).length).toBe(1);
    await expectRefused(late.id, claimB, late.text);
    await releaseHeldClaim(alice, claimB);
    await expectDelivered(late.id, late.text);
    console.log('ACK_ATTACK', 'A4 replaced claim', 'refused');

    // A5: the answer of a lost connection goes out on the next one. The relay frees the claim at the drop and sends the
    // message again by itself, so a new claim is waiting by then.
    const generation = await holdNext('A5 old-generation');
    await alice.evaluate(async () => await (globalThis as typeof globalThis & { __K3NCRYPT_MUX_RECONNECT__?: () => Promise<void> }).__K3NCRYPT_MUX_RECONNECT__?.());
    await expect.poll(() => muxSnapshot(alice), { timeout: 30_000 }).toMatchObject({ authenticated: true, roomSubscriptionCount: 2 });
    await expect.poll(() => currentClaim(generation.id), { timeout: 25_000 }).not.toBe(generation.claimId);
    const newClaim = (await currentClaim(generation.id))!;
    expect(newClaim).toBeTruthy();
    await expectHeld(newClaim);
    const oldAnswer = await heldResponse(alice, generation.claimId); const newAnswer = await heldResponse(alice, newClaim);
    expect(oldAnswer.connectionGeneration).not.toBe(newAnswer.connectionGeneration);
    await releaseHeldClaim(alice, generation.claimId);
    await expect.poll(() => onWire({ id: generation.id, claimId: generation.claimId }).length).toBe(1);
    await expectRefused(generation.id, newClaim, generation.text);
    await releaseHeldClaim(alice, newClaim);
    await expectDelivered(generation.id, generation.text);
    console.log('ACK_ATTACK', 'A5 old generation', 'refused');

    // A7: unsubscribe invalidates the room authority before the held callback.
    const unsubscribed = await holdNext('A7 post-unsubscribe');
    await alice.evaluate(async id => await (globalThis as typeof globalThis & { __K3NCRYPT_MUX_UNSUBSCRIBE_ROOM__?: (roomId: string) => Promise<void> }).__K3NCRYPT_MUX_UNSUBSCRIBE_ROOM__?.(id), aliceRoom.roomId);
    await releaseHeldClaim(alice, unsubscribed.claimId);
    await expect.poll(() => onWire({ id: unsubscribed.id, claimId: unsubscribed.claimId, outcome: 'accepted' }).length).toBe(1);
    await expectRefused(unsubscribed.id, unsubscribed.claimId, unsubscribed.text);
    await installAckPolicy(alice, 'pass');
    await expireClaim(unsubscribed.id, unsubscribed.claimId);
    await alice.evaluate(async id => await (globalThis as typeof globalThis & { __K3NCRYPT_MUX_RESUBSCRIBE_ROOM__?: (roomId: string) => Promise<void> }).__K3NCRYPT_MUX_RESUBSCRIBE_ROOM__?.(id), aliceRoom.roomId);
    await expectDelivered(unsubscribed.id, unsubscribed.text);
    console.log('ACK_ATTACK', 'A7 after unsubscribe', 'refused');

    // A6: Carol knows every field of Alice's answer and tries each way in: an application event, the one-chat relay's
    // own events, and raw ACK packets for any number the relay could be waiting for.
    const unauthorized = await holdNext('A6 unauthorized-device');
    const stolen = await heldResponse(alice, unauthorized.claimId);
    expect(stolen).toMatchObject({ outcome: 'accepted', id: unauthorized.id, claimId: unauthorized.claimId });
    await carol.evaluate(payload => {
      (globalThis as typeof globalThis & { __K3NCRYPT_MUX_FORGED_ACK__?: (payload: Record<string, unknown>) => void }).__K3NCRYPT_MUX_FORGED_ACK__?.(payload);
    }, stolen);
    carolWire.inject(`42${JSON.stringify(['received', { id: unauthorized.id, claimId: unauthorized.claimId }])}`);
    carolWire.inject(`42${JSON.stringify(['recipient-rejected', { id: unauthorized.id, roomId: aliceRoom.roomId, claimId: unauthorized.claimId, reasonClass: 'unsupported-message' }])}`);
    for (let packet = 0; packet < 200; packet += 1) carolWire.inject(`43${packet}${JSON.stringify([stolen])}`);
    await expectRefused(unauthorized.id, unauthorized.claimId, unauthorized.text);
    await releaseHeldClaim(alice, unauthorized.claimId);
    await expectDelivered(unauthorized.id, unauthorized.text);
    console.log('ACK_ATTACK', 'A6 other device', 'refused');

    // A9/A12: the valid ACK counts once. The Socket.IO client drops a second callback, so the copy is put on the wire
    // itself, while the next message waits: it must not be taken for that one.
    const valid = await holdNext('A9 valid');
    await releaseHeldClaim(alice, valid.claimId);
    await expectDelivered(valid.id, valid.text);
    const [first] = onWire({ id: valid.id, claimId: valid.claimId, outcome: 'accepted' });
    expect(first).toBeDefined();
    const next = await holdNext('A12 after a duplicate');
    aliceWire.inject(first.raw); aliceWire.inject(first.raw);
    await expectRefused(next.id, next.claimId, next.text);
    await expect(delivery(bob, valid.text)).toHaveText('Delivered');
    await releaseHeldClaim(alice, next.claimId);
    await expectDelivered(next.id, next.text);
    console.log('ACK_ATTACK', 'A12 duplicate', 'refused');

    // A used message proof is refused on the same connection, and nothing is stored a second time.
    await installAckPolicy(alice, 'pass');
    const proofText = `A12 used proof ${randomUUID()}`;
    await alice.locator('.conversation-row').filter({ hasText: 'Bob' }).click();
    await expect.poll(() => alice.locator('html').getAttribute('data-k3ncrypt-conversation-open'), { timeout: 30_000 }).toMatch(/^(connected|same-room)$/);
    await expect(alice.locator('.chat-header')).toContainText('Bob', { timeout: 30_000 });
    await sendAndConfirm(alice, proofText);
    const toBob = { channel: aliceRoom.roomId, mailbox: aliceRoom.peerRoutingAddress };
    await expect.poll(() => offline.countDocuments(toBob), { timeout: 10_000 }).toBe(0);
    await expect(alice.evaluate(async () => await (globalThis as typeof globalThis & { __K3NCRYPT_MUX_REPLAY_LAST_PROOF__?: () => Promise<boolean> }).__K3NCRYPT_MUX_REPLAY_LAST_PROOF__?.())).resolves.toBe(true);
    await relaySettles();
    expect(await offline.countDocuments(toBob)).toBe(0);
    await expect(bob.locator('.message-text').filter({ hasText: proofText })).toHaveCount(1);
    console.log('ACK_ATTACK', 'A12 used proof', 'refused');

    // A8: revoking the device in the isolated durable trust store while a
    // callback is pending prevents the live relay from deleting the mailbox row.
    const revoked = await holdNext('A8 revoked-device');
    const owners = (await database.collection<{ hash: string; routingOwners?: { address: string; state: string; accountIdentityReference: string; deviceId: string }[] }>('links').findOne({ hash: aliceRoom.roomId }))?.routingOwners;
    const owner = owners?.find((item) => item.address === aliceRoom.localRoutingAddress && item.state === 'active');
    expect(owner).toBeDefined();
    expect((await database.collection('device_lifecycle').updateOne({ accountIdentityReference: owner!.accountIdentityReference, deviceId: owner!.deviceId, state: 'active' }, { $set: { state: 'revoked', revokedAt: new Date() }, $inc: { trustEpoch: 1 } })).modifiedCount).toBe(1);
    await releaseHeldClaim(alice, revoked.claimId);
    await expect.poll(() => onWire({ id: revoked.id, claimId: revoked.claimId, outcome: 'accepted' }).length).toBe(1);
    await expectRefused(revoked.id, revoked.claimId, revoked.text);
    console.log('ACK_ATTACK', 'A8 revoked device', 'refused');
  } finally {
    await a.close(); await b.close(); await c.close();
    await database.dropDatabase(); await mongo.close();
  }
});
