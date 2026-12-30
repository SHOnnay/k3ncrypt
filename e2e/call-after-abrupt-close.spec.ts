import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { connectedPair } from './usabilityHelpers';

/**
 * A browser goes away in the middle of a call without hanging up, comes back and calls again [two-browser E2E].
 * Run on both connections: PLAYWRIGHT_MUX_STAGE1=true npx playwright test e2e/call-after-abrupt-close.spec.ts
 */
test.use({ launchOptions: { args: ['--mute-audio', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] } });
const passphrase = 'alpha-family-existing-account-2026';
async function say(from: Page, to: Page, text: string) {
  for (const page of [to, from]) await page.getByRole('button', { name: 'Chats', exact: true }).click();
  await from.locator('#msg-input').fill(text); await from.locator('#send-btn').click();
  await expect(to.locator('#messages-area')).toContainText(text, { timeout: 30_000 });
}
async function unlock(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Unlock this device', exact: true }).click();
  await page.locator('input[type=password]').fill(passphrase);
  await page.getByRole('button', { name: 'Unlock account', exact: true }).click();
}
async function startCall(page: Page) {
  await page.getByRole('button', { name: 'Calls', exact: true }).click();
  const button = page.getByRole('button', { name: 'Start audio call', exact: true });
  await expect(button).toBeEnabled({ timeout: 30_000 }); await button.click();
}
async function connectCall(caller: Page, callee: Page) {
  await startCall(caller);
  await callee.getByRole('button', { name: 'Accept call', exact: true }).click({ timeout: 45_000 });
  for (const page of [caller, callee]) await expect(page.locator('#call-status')).toHaveText('Connected', { timeout: 45_000 });
}
/** The tab dies: no hang-up, no unload work. The same browser profile opens again. */
async function reopen(context: BrowserContext, page: Page): Promise<Page> {
  await page.close({ runBeforeUnload: false });
  const next = await context.newPage();
  await unlock(next);
  return next;
}

for (const [who, how] of [['caller', 'closed'], ['callee', 'closed'], ['caller', 'reloaded']] as const) {
  test(`the ${who}'s tab is ${how} during a call: the next call, from that side, and messages work`, async ({ browser }) => {
    test.setTimeout(240_000);
    const { a, b, alice, bob } = await connectedPair(browser);
    try {
      await say(alice, bob, 'warm up one'); await say(bob, alice, 'warm up two');
      await connectCall(alice, bob);
      let back = who === 'caller' ? alice : bob; const other = who === 'caller' ? bob : alice;
      if (how === 'closed') back = await reopen(who === 'caller' ? a : b, back); else await unlock(back);
      // The other side still shows the old call until it notices; a person ends it.
      await other.getByRole('button', { name: 'End call', exact: true }).click({ timeout: 10_000 }).catch(() => undefined);
      await connectCall(back, other);
      await back.getByRole('button', { name: 'End call', exact: true }).click();
      await expect(other.locator('.call-info')).not.toBeVisible({ timeout: 20_000 });
      await say(back, other, 'after the close one'); await say(other, back, 'after the close two');
    } finally { await a.close(); await b.close(); }
  });
}

// The tab dies while a call signal is being encrypted: the new session state never reaches the disk.
test('a tab closed while a call signal is being saved keeps the chat working', async ({ browser }) => {
  test.setTimeout(240_000);
  const { a, b, alice, bob } = await connectedPair(browser);
  try {
    await say(alice, bob, 'warm up one'); await say(bob, alice, 'warm up two');
    await alice.evaluate(() => {
      const put = IDBObjectStore.prototype.put; const page = window as typeof window & { stopped?: boolean };
      IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
        if (page.stopped || JSON.stringify(args).includes('vodozemac-session:')) { page.stopped = true; throw new DOMException('the tab is gone', 'AbortError'); }
        return put.apply(this, args);
      };
    });
    await startCall(alice);
    await alice.waitForFunction(() => (window as typeof window & { stopped?: boolean }).stopped === true, undefined, { timeout: 20_000 });
    const again = await reopen(a, alice);
    await again.getByRole('button', { name: 'Calls', exact: true }).click();
    await expect(again.getByRole('button', { name: 'Start audio call', exact: true })).toBeEnabled({ timeout: 30_000 });
    await say(again, bob, 'after the close one'); await say(bob, again, 'after the close two');
    await connectCall(again, bob);
  } finally { await a.close(); await b.close(); }
});

// The phone test of 2026-12-29: the browser comes back and calls at once, while its own first message (the name it sends
// after every start) is still on its way and the contact is away.
test('a call started while the first message after a start is still going out follows the contact’s answer', async ({ browser }) => {
  test.setTimeout(240_000);
  const { a, b, alice, bob } = await connectedPair(browser);
  try {
    await say(alice, bob, 'warm up one'); await say(bob, alice, 'warm up two');
    await connectCall(alice, bob);
    await alice.close({ runBeforeUnload: false }); await bob.goto('about:blank');
    const again = await a.newPage();
    let asked = false; let sentLate = 0; const waiting: (() => void)[] = [];
    await again.routeWebSocket(/\/socket\.io\//, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((message) => {
        const event = typeof message === 'string' ? /^42\d*\["([a-z-]+)"/.exec(message)?.[1] : undefined;
        if (!asked && (event === 'mux-send-message' || event === 'chat-message')) { sentLate += 1; waiting.push(() => server.send(message)); return; }
        if (event === 'mux-call-wake' || event === 'call-wake') { asked = true; waiting.splice(0).forEach((send) => send()); setTimeout(() => server.send(message), 1_500); return; }
        server.send(message);
      });
      server.onMessage((message) => ws.send(message));
    });
    await unlock(again);
    await startCall(again);
    await expect(again.locator('#call-status')).toHaveText('Calling… their phone may need to wake', { timeout: 15_000 });
    expect(sentLate).toBeGreaterThan(0);
    await unlock(bob);
    await bob.getByRole('button', { name: 'Accept call', exact: true }).waitFor({ state: 'visible', timeout: 45_000 });
    await expect(again.locator('#call-status')).toHaveText('Ringing...', { timeout: 10_000 });
    await bob.getByRole('button', { name: 'Accept call', exact: true }).click();
    await expect(again.locator('#call-status')).toHaveText('Connected', { timeout: 45_000 });
    await again.getByRole('button', { name: 'End call', exact: true }).click();
    await expect(bob.locator('.call-info')).not.toBeVisible({ timeout: 20_000 });
  } finally { await a.close(); await b.close(); }
});
