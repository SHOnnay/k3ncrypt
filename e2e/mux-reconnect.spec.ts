import { test, expect, type Page, type WebSocketRoute } from '@playwright/test';
import { connectedPair } from './usabilityHelpers';

/**
 * K3-601 [two-browser E2E]: the shared connection drops and returns, and the first authentication on the new connection
 * fails (the relay was still starting). The client used to stay connected without a single chat subscribed until the
 * page was reloaded or hidden and shown: nothing arrived and calls did not ring. The connection itself is cut, as in a
 * relay restart: taking the browser offline would not show it, because its `online` event repairs the chats.
 */
test.skip(process.env.PLAYWRIGHT_MUX_STAGE1 !== 'true', 'Needs the multiplexed relay.');
const passphrase = 'alpha-family-existing-account-2026';
const snapshot = (page: Page) => page.evaluate(() => (globalThis as typeof globalThis & { __K3NCRYPT_MUX_SNAPSHOT__?: () => unknown }).__K3NCRYPT_MUX_SNAPSHOT__?.());
const send = async (from: Page, to: Page, text: string): Promise<void> => {
  await from.locator('#msg-input').fill(text); await from.locator('#send-btn').click();
  await expect(to.locator('.message-text').filter({ hasText: text })).toHaveCount(1, { timeout: 30_000 });
};
const reopen = async (page: Page): Promise<void> => {
  await page.reload();
  await page.getByRole('button', { name: 'Unlock this device', exact: true }).click();
  await page.locator('input[type=password]').fill(passphrase);
  await page.getByRole('button', { name: 'Unlock account', exact: true }).click();
  await expect(page.locator('.chat-header')).toBeVisible({ timeout: 30_000 });
};

test('chats come back after a drop although the first authentication fails, and each message shows once', async ({ browser }) => {
  test.setTimeout(240_000);
  const { a, b, alice, bob } = await connectedPair(browser, true);
  await send(alice, bob, 'warm up one'); await send(bob, alice, 'warm up two');
  // Playwright routes only sockets of pages loaded after this, so the gate goes in before Alice reopens the app.
  let blocked = false; const open = new Set<WebSocketRoute>();
  await alice.routeWebSocket(/\/socket\.io\//, (ws) => { if (blocked) { void ws.close(); return; } open.add(ws); ws.connectToServer(); });
  await alice.route(/\/socket\.io\//, (route) => blocked ? route.abort() : route.continue());
  await reopen(alice); await reopen(bob);
  const ready = { connected: true, authenticated: true, roomSubscriptionCount: 1 };
  for (const page of [alice, bob]) await expect.poll(() => snapshot(page), { timeout: 30_000 }).toMatchObject(ready);

  let refused = 0;
  await alice.route('**/api/device-trust/proof', async (route) => {
    if (refused === 0 && (route.request().postDataJSON() as { operation?: string }).operation === 'relay:connect') { refused += 1; await route.abort('failed'); return; }
    await route.continue();
  });
  blocked = true; for (const ws of open) await ws.close();
  await expect.poll(() => snapshot(alice), { timeout: 15_000 }).toMatchObject({ connected: false, roomSubscriptionCount: 0 });
  await bob.locator('#msg-input').fill('sent while Alice was away'); await bob.locator('#send-btn').click();
  blocked = false;

  await expect.poll(() => snapshot(alice), { timeout: 30_000 }).toMatchObject(ready);
  expect(refused).toBe(1);
  await expect(alice.locator('.message-text').filter({ hasText: 'sent while Alice was away' })).toHaveCount(1, { timeout: 30_000 });
  await expect(bob.locator('.message.sent').filter({ hasText: 'sent while Alice was away' }).locator('.message-delivery-details summary')).toHaveText('Delivered', { timeout: 60_000 });
  await send(alice, bob, 'Alice after the drop'); await send(bob, alice, 'Bob after the drop');
  await a.close(); await b.close();
});
