import { test, expect, type Page } from '@playwright/test';
import { connectedPair } from './usabilityHelpers';

// K3-308 N+1 in two real browsers through the real relay: a signed request, the fresh session, and what must still work after it.
test.use({ launchOptions: { args: ['--mute-audio', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] } });

const send = async (from: Page, to: Page, text: string) => {
  await from.locator('#msg-input').fill(text);
  await from.locator('#msg-input').press('Enter');
  await expect(to.locator('.message.received', { hasText: text })).toHaveCount(1, { timeout: 30_000 });
};
const askForRepair = (page: Page) => page.evaluate(() =>
  (globalThis as typeof globalThis & { __k3ncryptRequestSignedSessionRepair: () => Promise<boolean> }).__k3ncryptRequestSignedSessionRepair());

test('a signed repair renews the session on both sides; messages and calls work after it', async ({ browser }) => {
  test.setTimeout(240_000);
  const { a, b, alice, bob } = await connectedPair(browser, true);
  await send(alice, bob, 'before one'); await send(bob, alice, 'before two');

  expect(await askForRepair(bob)).toBe(true);
  for (const page of [alice, bob]) await expect(page.getByTestId('session-note')).toHaveText('Secure session renewed', { timeout: 30_000 });
  await send(alice, bob, 'after one'); await send(bob, alice, 'after two');
  // Nothing from before the repair is shown twice, and the session start itself is not a message.
  for (const page of [alice, bob]) {
    await expect(page.locator('.message.received')).toHaveCount(2);
    await expect(page.locator('.message.sent')).toHaveCount(2);
  }

  await alice.getByRole('button', { name: 'Calls', exact: true }).click();
  await alice.getByRole('button', { name: 'Start audio call', exact: true }).click();
  await bob.getByRole('button', { name: 'Accept call', exact: true }).click({ timeout: 30_000 });
  await expect(alice.locator('#call-status')).toHaveText('Connected', { timeout: 30_000 });
  await alice.getByRole('button', { name: 'End call', exact: true }).click();
  await a.close(); await b.close();
});
