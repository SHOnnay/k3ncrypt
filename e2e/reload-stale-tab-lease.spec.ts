import { test, expect } from '@playwright/test';
import { connectedPair } from './usabilityHelpers';

// K3-206: a tab that died without its unload handler (crash, killed mobile tab, closed test browser) left a lease that
// lingered up to 15 s, and the reloaded page refused the chat ("active in another tab", listed under Needs attention).
test('a reload after a tab died without unloading opens the chat directly', async ({ browser }) => {
  test.setTimeout(180_000);
  const { a, b, alice } = await connectedPair(browser);
  try {
    // Simulate the dead tab: every conversation lease now belongs to a tab that will never refresh it.
    await alice.evaluate(() => {
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key?.startsWith('k3ncrypt-tab-lease:')) localStorage.setItem(key, `dead-tab:${Date.now() + 14_000}`);
      }
    });
    await alice.evaluate(() => { window.onpagehide = null; });
    await alice.reload();
    await alice.getByRole('button', { name: 'Unlock this device', exact: true }).click({ timeout: 30_000 });
    await alice.locator('input[type=password]').fill('alpha-family-existing-account-2026');
    await alice.getByRole('button', { name: 'Unlock account', exact: true }).click();
    await expect(alice.locator('.chat-header')).toContainText('Bob', { timeout: 45_000 });
    await expect(alice.getByText('active in another tab')).toHaveCount(0);
    await expect(alice.getByText('Needs attention', { exact: false })).toHaveCount(0);
  } finally {
    await a.close(); await b.close();
  }
});
