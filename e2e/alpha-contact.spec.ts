import { copyMyCode } from './usabilityHelpers';
import { test, expect, type Page } from '@playwright/test';
const passphrase = 'alpha-family-existing-account-2026';
async function create(page: Page, name: string) {
  await page.goto('/');
  await page.locator('#show-create-account').click();
  await page.getByRole('textbox', { name: 'Display name', exact: true }).fill(name);
  await page.locator('#local-passphrase').fill(passphrase);
  await page.locator('#local-passphrase-confirm').fill(passphrase);
  await page.getByRole('button', { name: 'Create secure account' }).click();
  await expect(page.getByRole('textbox', { name: 'Private invitation' })).toHaveValue(/#(?:invite|modern)=/);
  await page.getByRole('button', { name: 'Continue to your chats' }).click();
}
async function security(page: Page) {
  await page.getByRole('button', { name: 'Open settings' }).click();
  await page.getByRole('button', { name: /^Security Your security number/ }).click();
}
async function ownIdentity(page: Page): Promise<string> {
  await security(page);
  await expect(page.locator('.verification-security-details')).toHaveCount(1);
  await page.locator('.verification-security-details > summary').click();
  const qr = await copyMyCode(page);
  await page.getByRole('button', { name: 'Close settings' }).click();
  return JSON.parse(qr).fingerprint as string;
}
async function invite(page: Page): Promise<string> {
  await page.locator('.new-conversation').click();
  await page.locator('#show-create-account').click();
  await expect(page.locator('#local-passphrase')).toHaveCount(0);
  await page.getByRole('button', { name: 'Create invitation', exact: true }).click();
  const input = page.getByRole('textbox', { name: 'Private invitation' });
  await expect(input).toHaveValue(/#(?:invite|modern)=/);
  const link = await input.inputValue();
  await page.getByRole('button', { name: 'Continue to your chats' }).click();
  return link;
}

test('independent accounts connect, exchange claimed names, explicitly verify, and retain identity', async ({ browser }) => {
  test.setTimeout(120000);
  const a = await browser.newContext(); const b = await browser.newContext();
  const alice = await a.newPage(); const bob = await b.newPage();
  alice.setDefaultTimeout(10000); bob.setDefaultTimeout(10000);
  const outbound: string[] = []; const external: string[] = [];
  for (const page of [alice, bob]) {
    page.on('request', (request) => { const url = new URL(request.url()); if (url.protocol.startsWith('http') && url.hostname !== '127.0.0.1') external.push(url.hostname); if (request.method() !== 'GET') outbound.push(request.postData() ?? ''); });
    page.on('websocket', (socket) => socket.on('framesent', (frame) => outbound.push(String(frame.payload))));
  }
  await create(alice, 'Alpha Alice'); await create(bob, 'Alpha Bob');
  const aliceIdentity = await ownIdentity(alice); const bobIdentity = await ownIdentity(bob);
  const first = await invite(alice);
  // A locked existing account accepts the pending URL invitation after unlocking.
  await bob.goto(first); await bob.reload();
  await bob.getByRole('button', { name: 'Unlock and accept invitation' }).click();
  await expect(bob.locator('#channel-hash')).toHaveValue(/(?:invite|modern)=/);
  await bob.locator('input[type=password]').fill(passphrase);
  await bob.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(bob.locator('#channel-hash')).not.toBeVisible();
  await expect(bob.locator('.chat-header')).toContainText('Alpha Alice', { timeout: 20000 });
  await expect(alice.locator('.chat-header')).toContainText('Alpha Bob', { timeout: 20000 });
  expect(await ownIdentity(bob)).toBe(bobIdentity);
  expect(await ownIdentity(alice)).toBe(aliceIdentity);
  // The second relationship uses both unlocked accounts and asks for no new passphrase.
  const second = await invite(alice);
  await bob.locator('.new-conversation').click();
  await bob.getByRole('button', { name: 'I have an invitation' }).click();
  await bob.locator('#channel-hash').fill(second);
  await expect(bob.locator('input[type=password]')).toHaveCount(0);
  await bob.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(bob.locator('#channel-hash')).not.toBeVisible();
  await expect(bob.locator('.chat-header')).toContainText('Alpha Alice');
  expect(await ownIdentity(bob)).toBe(bobIdentity);
  const contactsBefore = await bob.locator('.conversation-row').count();
  await bob.locator('.new-conversation').click(); await bob.getByRole('button', { name: 'I have an invitation' }).click();
  await bob.locator('#channel-hash').fill(second); await bob.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(bob.locator('#channel-hash')).not.toBeVisible();
  await expect(bob.locator('.chat-header')).toContainText('Alpha Alice');
  expect(await bob.locator('.conversation-row').count()).toBe(contactsBefore);
  await alice.locator('.chat-footer').getByRole('button', { name: 'Check now' }).click();
  await bob.locator('.chat-footer').getByRole('button', { name: 'Check now' }).click();
  await alice.getByRole('button', { name: 'No', exact: true }).click(); await alice.getByRole('button', { name: 'No, we’ll call', exact: true }).click();
  await bob.getByRole('button', { name: 'No', exact: true }).click(); await bob.getByRole('button', { name: 'No, we’ll call', exact: true }).click();
  const aliceCode = alice.getByLabel('Security number', { exact: true });
  const bobCode = bob.getByLabel('Security number', { exact: true });
  await expect(aliceCode).toHaveText(/\d{5}( · \d{5}){5}/);
  await expect(bobCode).toHaveText(await aliceCode.textContent() ?? '');
  await alice.locator('.verification-security-details > summary').click();
  await bob.locator('.verification-security-details > summary').click();
  const aliceQr = await copyMyCode(alice);
  const bobQr = await copyMyCode(bob);
  const mark = bob.getByRole('button', { name: 'Confirm', exact: true });
  await bob.getByLabel('Their code', { exact: true }).fill(bobQr);
  await bob.getByRole('button', { name: 'Check their code' }).click();
  await expect(mark).toHaveCount(0); // Confirm appears only after a matching code
  await expect(bob.locator('.verification-view')).toContainText('This isn’t Alpha Alice’s code.');
  await bob.getByLabel('Their code', { exact: true }).fill(aliceQr);
  await bob.getByRole('button', { name: 'Check their code' }).click();
  await expect(mark).toBeVisible();
  await expect(bob.locator('.verification-summary')).toContainText('Not checked yet');
  await mark.click(); await bob.getByRole('button', { name: 'Back to chat' }).click();
  await expect(bob.locator('.chat-header')).toContainText('Checked on this device');
  await alice.getByRole('button', { name: 'Close settings' }).click();
  await alice.getByRole('button', { name: 'Open settings' }).click(); await alice.locator('.settings-row').filter({ hasText: 'Profile' }).click();
  await alice.locator('#local-profile-name').fill('Alice Updated'); await alice.getByRole('button', { name: 'Save display name' }).click();
  await expect(bob.locator('.chat-header')).toContainText('Alice Updated');
  await expect(bob.locator('.chat-header')).toContainText('Checked on this device');
  await alice.getByRole('button', { name: 'Close settings' }).click();
  await bob.getByRole('button', { name: 'Contacts', exact: true }).click();
  bob.once('dialog', async (dialog) => { await dialog.accept('My sister'); });
  // Edit name lives in each row's ⋯ menu.
  await bob.locator('.contact-row').first().getByRole('button', { name: /^More actions for / }).click();
  await bob.getByRole('menuitem', { name: 'Edit name' }).click();
  await bob.getByRole('button', { name: 'Chats', exact: true }).click();
  await expect(bob.locator('.chat-header')).toContainText('My sister');
  await alice.getByRole('button', { name: 'Open settings' }).click(); await alice.locator('.settings-row').filter({ hasText: 'Profile' }).click();
  await alice.locator('#local-profile-name').fill('Alice Again'); await alice.getByRole('button', { name: 'Save display name' }).click();
  await expect(bob.locator('.chat-header')).toContainText('My sister');
  // Reopen checks that trust and the existing local account survive unlocking.
  await bob.reload(); await bob.getByRole('button', { name: 'Unlock this device', exact: true }).click();
  await bob.locator('input[type=password]').fill(passphrase); await bob.getByRole('button', { name: 'Unlock account', exact: true }).click();
  await expect(bob.locator('.chat-header')).toContainText('Checked on this device');
  expect(await ownIdentity(bob)).toBe(bobIdentity);
  expect(external).toEqual([]);
  expect(outbound.join('')).not.toMatch(/Alpha Alice|Alpha Bob|Alice Updated|Alice Again|My sister/);
  await a.close(); await b.close();
});
