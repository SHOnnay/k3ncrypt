import { test, expect, type Locator, type Page } from '@playwright/test';
import { resolve } from 'node:path';
import { connectedPair } from './usabilityHelpers';
import { fsUrl } from './fsUrl';

const storageModule = `${fsUrl(resolve('service/src/storage/secureVault.ts'))}`;
const persistenceModule = `${fsUrl(resolve('service/src/storage/persistence.ts'))}`;
const passphrase = 'alpha-family-existing-account-2026';
async function unlock(page: Page) {
  await page.reload();
  await page.getByRole('button', { name: 'Unlock this device', exact: true }).click();
  await page.locator('input[type=password]').fill(passphrase);
  await page.getByRole('button', { name: 'Unlock account', exact: true }).click();
  await page.getByRole('button', { name: 'Contacts', exact: true }).click();
}
/** Archive and Remove live in each Contacts row's ⋯ menu. */
async function openRowMenu(row: Locator) {
  const more = row.getByRole('button', { name: /^More actions for / });
  if (await more.getAttribute('aria-expanded') !== 'true') await more.click();
}
async function archive(page: Page, name: string, accept = true) {
  await openRowMenu(page.locator('.contact-row').filter({ hasText: name }).last());
  page.once('dialog', dialog => accept ? dialog.accept() : dialog.dismiss());
  await page.getByRole('menuitem', { name: `Archive conversation ${name}`, exact: true }).click();
}
async function protectedDigests(page: Page) {
  return page.evaluate(async ({ storageModule, persistenceModule, passphrase }) => {
    const { BrowserSecureStorage } = await import(/* @vite-ignore */ storageModule);
    const { IndexedDbVaultPersistence } = await import(/* @vite-ignore */ persistenceModule);
    const vault = new BrowserSecureStorage(new IndexedDbVaultPersistence()); await vault.unlock(passphrase);
    try {
      const records = JSON.parse(new TextDecoder().decode(await vault.read('product-session', 'conversations')));
      const peer = records.find((item: { remoteAddress?: string }) => item.remoteAddress);
      const digest = async (bytes: ArrayBuffer) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))).join(',');
      return { identity: await digest(await vault.read('contact-identity', peer.remoteAddress)), history: await digest(await vault.read('product-messages', peer.roomId)) };
    } finally { vault.lock(); }
  }, { storageModule, persistenceModule, passphrase });
}

test('local archive is confirmed, survives unlock, preserves verified identity/history and restores messaging', async ({ browser }) => {
  test.setTimeout(90_000);
  const { a, b, alice, bob } = await connectedPair(browser);
  try {
    await alice.locator('#msg-input').fill('History stays encrypted and saved'); await alice.locator('#send-btn').click();
    await expect(bob.locator('#messages-area')).toContainText('History stays encrypted and saved');
    await alice.getByRole('button', { name: 'Contacts', exact: true }).click();
    await expect(alice.locator('.contact-row').filter({ hasText: 'Bob' })).toContainText('Checked on this device');
    const before = await protectedDigests(alice);
    await archive(alice, 'Bob', false);
    await expect(alice.locator('.contact-row').filter({ hasText: 'Bob' })).toHaveCount(1);
    await archive(alice, 'Bob');
    await expect(alice.locator('.contact-row').filter({ hasText: 'Bob' })).toHaveCount(0);
    await expect(alice.getByRole('region', { name: 'Conversations', exact: true }).locator('.conversation-row').filter({ hasText: 'Bob' })).toHaveCount(0);
    await unlock(alice);
    const archived = alice.locator('details[aria-label="Archived conversations"]');
    await archived.locator('summary').click();
    await expect(archived).toContainText('Bob');
    expect(await protectedDigests(alice)).toEqual(before);
    await archived.getByRole('button', { name: 'Restore conversation Bob', exact: true }).click();
    await expect(alice.locator('.contact-row').filter({ hasText: 'Bob' })).toContainText('Checked on this device');
    await alice.locator('.contact-row').filter({ hasText: 'Bob' }).getByRole('button', { name: /^Message / }).click();
    await expect(alice.locator('#messages-area')).toContainText('History stays encrypted and saved');
    await bob.locator('#msg-input').fill('Messaging after local restore'); await bob.locator('#send-btn').click();
    await expect(alice.locator('#messages-area')).toContainText('Messaging after local restore');
  } finally { await a.close(); await b.close(); }
});

test('expired, deleted, unknown and invalid disposable records stay separate and cannot gain trust through archive/restore', async ({ browser }, testInfo) => {
  test.setTimeout(90_000);
  const { a, b, alice } = await connectedPair(browser);
  const unknownRoom = '00000000-0000-4000-8000-000000000091';
  try {
    const deletedRoom = await alice.evaluate(async ({ storageModule, persistenceModule, passphrase, unknownRoom }) => {
      const { BrowserSecureStorage } = await import(/* @vite-ignore */ storageModule);
      const { IndexedDbVaultPersistence } = await import(/* @vite-ignore */ persistenceModule);
      const vault = new BrowserSecureStorage(new IndexedDbVaultPersistence()); await vault.unlock(passphrase);
      try {
        const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).buffer;
        const records = JSON.parse(new TextDecoder().decode(await vault.read('product-session', 'conversations')));
        const peer = records.find((item: { remoteAddress?: string }) => item.remoteAddress); peer.updatedAt = Date.now() + 1000;
        records.push({ version: 1, roomId: unknownRoom, controlCapability: 'a'.repeat(43), label: 'Private contact', remoteAddress: 'fixture-unknown-peer', remoteIdentityCommitment: 'K3 ' + 'A'.repeat(43), relationship: 'accepted', bootstrapState: 'ESTABLISHED', updatedAt: 1 });
        records.push({ version: 1, roomId: '00000000-0000-4000-8000-000000000092', controlCapability: 'a'.repeat(43), label: 'Expired test invitation', relationship: 'invitation', pendingInvitationExpiresAt: Date.now() - 1, updatedAt: 1 });
        records.push({ malformed: 'retained synthetic entry' });
        await vault.write('product-session', 'conversations', encode(records));
        await vault.write('conversation-protocol', unknownRoom, encode({ version: 1, mode: 'modern', localAddress: 'fixture-local-address', remoteAddress: 'fixture-unknown-peer', routingProof: 'b'.repeat(43), sessionId: 'fixture-session' }));
        await vault.write('conversation-protocol', '00000000-0000-4000-8000-000000000093', encode({ syntheticOrphan: true }));
        return peer.roomId as string;
      } finally { vault.lock(); }
    }, { storageModule, persistenceModule, passphrase, unknownRoom });
    // Simulate the existing authorized room-status deletion response, without
    // deleting any backend data or altering the contact's pinned identity.
    await alice.route(`**/api/chat-link/status/${deletedRoom}`, route => route.fulfill({ status: 404, contentType: 'application/json', body: '{"state":"DELETED"}' }));
    await unlock(alice);
    // Nobody is Checked or Not checked yet: every entry is under Needs attention.
    await expect(alice.locator('.contacts-section--checked, .contacts-section--unchecked')).toHaveCount(0);
    const unavailable = alice.getByRole('main', { name: 'Contacts' }).getByRole('region', { name: /^Needs attention/ });
    // Closed on the server (Bob) and the expired invitation both say a new invitation is needed.
    await expect(unavailable.locator('.contact-row').filter({ hasText: 'Bob' })).toContainText('Needs a new invitation');
    await expect(unavailable.locator('.contact-row').filter({ hasText: 'Expired test invitation' })).toContainText('Needs a new invitation');
    await expect(unavailable).toContainText('Part of this chat’s saved data is missing, so it can’t open.');
    await expect(unavailable).not.toContainText('CONTACT_REGISTRY_MISSING');
    const invalid = unavailable.locator('.contact-row').filter({ hasText: 'Invalid saved entry' });
    await expect(invalid.getByRole('button', { name: /^More actions for / })).toHaveCount(0);
    // An entry that can't open offers Remove, which is a real removal: it does not come back and is not archived.
    const bobRow = unavailable.locator('.contact-row').filter({ hasText: 'Bob' });
    await openRowMenu(bobRow);
    await expect(alice.getByRole('menuitem', { name: /^Archive conversation/ })).toHaveCount(0);
    alice.once('dialog', dialog => dialog.accept());
    await alice.getByRole('menuitem', { name: 'Remove contact Bob', exact: true }).click();
    await expect(bobRow).toHaveCount(0);
    await expect(alice.locator('details[aria-label="Archived conversations"]')).toHaveCount(0);
    const unknown = unavailable.locator('.contact-row').filter({ hasText: 'saved data is missing' });
    await openRowMenu(unknown);
    alice.once('dialog', dialog => dialog.accept()); await alice.getByRole('menuitem', { name: /^Remove contact/ }).click();
    await expect(unavailable).not.toContainText('00000091');
    const intact = await alice.evaluate(async ({ storageModule, persistenceModule, passphrase }) => {
      const { BrowserSecureStorage } = await import(/* @vite-ignore */ storageModule);
      const { IndexedDbVaultPersistence } = await import(/* @vite-ignore */ persistenceModule);
      const vault = new BrowserSecureStorage(new IndexedDbVaultPersistence()); await vault.unlock(passphrase);
      try { return { unknownIdentityAbsent: !await vault.read('contact-identity', 'fixture-unknown-peer'), invalidRetained: new TextDecoder().decode(await vault.read('product-session', 'conversations')).includes('retained synthetic entry') }; }
      finally { vault.lock(); }
    }, { storageModule, persistenceModule, passphrase });
    expect(intact).toEqual({ unknownIdentityAbsent: true, invalidRetained: true });
    await alice.setViewportSize({ width: 360, height: 780 });
    expect(await alice.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    await alice.screenshot({ path: testInfo.outputPath('disposable-contact-categories.png') });
  } finally { await a.close(); await b.close(); }
});
