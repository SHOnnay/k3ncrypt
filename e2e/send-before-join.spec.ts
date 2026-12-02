import { test, expect, type Page } from '@playwright/test';
import { connectedPair } from './usabilityHelpers';

// Web gap 5 (Android A8.6 / K3-202): Send while the chat is still joining, and a quiet connecting notice.
const passphrase = 'alpha-family-existing-account-2026';
const send = async (page: Page, text: string) => {
  await page.getByRole('textbox', { name: 'Write a message', exact: true }).fill(text);
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
};
const unlock = async (page: Page) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Unlock this device', exact: true }).click();
  await page.locator('input[type=password]').fill(passphrase);
  await page.getByRole('button', { name: 'Unlock account', exact: true }).click();
};
const exactly = (text: string) => new RegExp(`^${text}$`);
const sentBubble = (page: Page, text: string) => page.locator('.message.sent').filter({ has: page.locator('.message-text', { hasText: exactly(text) }) });
/** Holds the room join (its device proof) until released; the unlock itself is local. */
const holdJoin = async (page: Page) => {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let held = 0;
  await page.route('**/api/device-trust/proof', async (route) => {
    held += 1; await released;
    await route.fallback().catch(() => undefined);
  });
  return { release: () => release(), held: () => held };
};

test('text sent while the chat joins goes out once, in order; lock drops it; the notice stays quiet', async ({ browser }) => {
  test.setTimeout(240_000);
  const { a, b, alice, bob } = await connectedPair(browser);
  await send(alice, 'before reload');
  await expect(bob.locator('.message-text').filter({ hasText: exactly('before reload') })).toBeVisible({ timeout: 30_000 });

  // 1. Reload and unlock while the join is held: the chat shows at once with its saved history.
  const join = await holdJoin(alice);
  await unlock(alice);
  await expect(alice.locator('.chat-header')).toContainText('Bob', { timeout: 30_000 });
  await expect(alice.locator('.message-text').filter({ hasText: exactly('before reload') })).toBeVisible();
  await expect(alice.locator('.chat-header')).not.toContainText('remains active');
  await expect.poll(join.held, { timeout: 30_000 }).toBeGreaterThan(0);

  // 2. Quiet notice: nothing waiting means silence, even past 5 seconds.
  await alice.waitForTimeout(6_000);
  await expect(alice.locator('.chat-header')).not.toContainText('Connecting…');
  await expect(alice.locator('.chat-header')).not.toContainText('offline');

  // 3. Send twice before the join: both show "Sending…"; with work waiting past 5 s the calm notice appears.
  await send(alice, 'queued one');
  await send(alice, 'queued two');
  for (const text of ['queued one', 'queued two']) {
    await expect(sentBubble(alice, text).locator('.message-delivery-details summary')).toHaveText('Sending…');
  }
  await expect(alice.locator('.chat-header .connection-status')).toHaveText('Connecting… Messages will send when you’re back online.');

  // 4. The join completes: each text is sent exactly once, in order, and the header settles.
  join.release();
  await expect(bob.locator('.message-text').filter({ hasText: exactly('queued two') })).toBeVisible({ timeout: 45_000 });
  await expect(alice.locator('.chat-header .connection-status')).toHaveText('Connected', { timeout: 30_000 });
  const bobTexts = async () => (await bob.locator('.message-text').allTextContents()).map((text) => text.trim());
  expect((await bobTexts()).filter((text) => text.startsWith('queued '))).toEqual(['queued one', 'queued two']);
  await expect(alice.locator('.message-text').filter({ hasText: exactly('queued one') })).toHaveCount(1);
  await expect(alice.locator('.message-text').filter({ hasText: exactly('queued two') })).toHaveCount(1);

  // 5. Not sent again on a later reconnect: reload and rejoin, then a fresh text arrives after nothing repeated.
  await unlock(alice);
  await expect(alice.locator('.chat-header .connection-status')).toHaveText('Connected', { timeout: 45_000 });
  await send(alice, 'after rejoin');
  await expect(bob.locator('.message-text').filter({ hasText: exactly('after rejoin') })).toBeVisible({ timeout: 30_000 });
  expect((await bobTexts()).filter((text) => text.startsWith('queued '))).toEqual(['queued one', 'queued two']);

  // 6. Lock drops what waited: queue a text while the join is held, lock, unlock, then send a marker text.
  const second = await holdJoin(alice);
  await unlock(alice);
  await expect(alice.locator('.chat-header')).toContainText('Bob', { timeout: 30_000 });
  await send(alice, 'dropped by lock');
  await expect(sentBubble(alice, 'dropped by lock')).toBeVisible();
  await alice.getByRole('button', { name: 'Lock now', exact: true }).first().click();
  await expect(alice.getByRole('button', { name: 'Unlock this device', exact: true })).toBeVisible({ timeout: 30_000 });
  second.release();
  await unlock(alice);
  await expect(alice.locator('.chat-header .connection-status')).toHaveText('Connected', { timeout: 45_000 });
  await expect(alice.locator('.message-text').filter({ hasText: exactly('dropped by lock') })).toHaveCount(0);
  await send(alice, 'after lock');
  await expect(bob.locator('.message-text').filter({ hasText: exactly('after lock') })).toBeVisible({ timeout: 30_000 });
  expect(await bobTexts()).not.toContain('dropped by lock');
  await a.close(); await b.close();
});
