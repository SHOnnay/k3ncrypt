import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'fs';
import { openBackupArchive, parseRecoveryWords } from '../service/src/backup/backupV1Open';

// Backup v1 web export (K3-303/304). The words stay inside this test; they are never printed.
const passphrase = 'alpha-family-existing-account-2026';
test.use({ launchOptions: { args: ['--mute-audio'] } });

const createAccount = async (page: Page, name: string) => {
  await page.goto('/');
  await page.locator('#show-create-account').click();
  await page.getByRole('textbox', { name: 'Display name', exact: true }).fill(name);
  await page.locator('#local-passphrase').fill(passphrase);
  await page.locator('#local-passphrase-confirm').fill(passphrase);
  await page.getByRole('button', { name: 'Create secure account' }).click();
  await expect(page.getByRole('button', { name: 'Open settings' })).toBeVisible({ timeout: 30_000 });
};

const openBackup = async (page: Page) => {
  await page.getByRole('button', { name: 'Open settings' }).click();
  await page.getByRole('button', { name: 'Backup Recovery key and backup files', exact: true }).click();
};

test('backup: new key after re-entry and a 3-word check, then two dated files that open with the words', async ({ browser, browserName }) => {
  test.skip(browserName !== 'chromium', 'one browser is enough for the download check');
  test.setTimeout(180_000);
  const a = await browser.newContext();
  const alice = await a.newPage();
  await createAccount(alice, 'Backup Alice');

  await openBackup(alice);
  await expect(alice.getByText('Not backed up yet')).toBeVisible();
  await expect(alice.getByRole('button', { name: 'Back up now' })).toBeDisabled();
  await expect(alice.getByText('Restore from backup')).toHaveCount(0);

  await alice.getByRole('button', { name: 'Create recovery key' }).click();
  await expect(alice.locator('#backup-passphrase')).toHaveAttribute('autocomplete', 'off');
  await alice.locator('#backup-passphrase').fill('not-the-right-passphrase');
  await alice.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(alice.getByText('That passphrase is not right.')).toBeVisible({ timeout: 30_000 });
  await expect(alice.getByTestId('recovery-words')).toHaveCount(0);
  await alice.locator('#backup-passphrase').fill(passphrase);
  await alice.getByRole('button', { name: 'Continue', exact: true }).click();
  const list = alice.getByTestId('recovery-words');
  await expect(list.locator('li')).toHaveCount(24, { timeout: 30_000 });
  const words = await list.locator('li').allInnerTexts();
  const asked = (await alice.locator('label[for^="backup-word-"]').allInnerTexts()).map((label) => Number(label.replace(/\D/g, '')) - 1);
  expect(asked).toHaveLength(3);
  await alice.locator('#backup-word-0').fill('wrong');
  await alice.locator('#backup-word-1').fill(words[asked[1]]);
  await alice.locator('#backup-word-2').fill(words[asked[2]]);
  await alice.getByRole('button', { name: 'I wrote them down' }).click();
  await expect(alice.getByText('Those words do not match.')).toBeVisible();
  await alice.locator('#backup-word-0').fill(words[asked[0]].toUpperCase());
  await alice.getByRole('button', { name: 'I wrote them down' }).click();
  await expect(alice.getByText('Recovery key saved. Now back up.')).toBeVisible();
  await expect(alice.getByRole('button', { name: 'Make a new recovery key' })).toBeVisible();

  await expect(alice.getByText('Not backed up with this key yet')).toBeVisible();

  await alice.getByRole('button', { name: 'Back up now' }).click();
  await alice.locator('#backup-passphrase').fill(passphrase);
  await alice.getByRole('button', { name: 'Continue', exact: true }).click();
  const saveButtons = alice.getByTestId('backup-save-step').getByRole('button', { name: /^Save k3ncrypt-web-/ });
  await expect(saveButtons).toHaveCount(2, { timeout: 30_000 });
  const downloads: import('@playwright/test').Download[] = [];
  for (const index of [0, 1]) {
    const next = alice.waitForEvent('download');
    await saveButtons.nth(index).click();
    downloads.push(await next);
  }
  const names = downloads.map((download) => download.suggestedFilename());
  expect(names[0]).toMatch(/^k3ncrypt-web-identity-kit-\d{8}-\d{4}\.k3b$/);
  expect(names[1]).toMatch(/^k3ncrypt-web-history-\d{8}-\d{4}\.k3b$/);
  const paths = await Promise.all(downloads.map(async (download) => (await download.path())!));
  // Nothing counts as a backup until the saved files are picked back: one file is not enough.
  await alice.locator('#backup-check-files').setInputFiles([{ name: names[0], mimeType: 'application/octet-stream', buffer: readFileSync(paths[0]) }]);
  await expect(alice.getByText('Those are not both files from this backup.')).toBeVisible();
  await alice.locator('#backup-check-files').setInputFiles(paths.map((path, index) => ({ name: names[index], mimeType: 'application/octet-stream', buffer: readFileSync(path) })));
  await expect(alice.getByText('Both backup files are saved.')).toBeVisible({ timeout: 15_000 });
  await expect(alice.getByText(/^Last backup: /)).toBeVisible();

  const parsed = await parseRecoveryWords(words.join(' '));
  if (parsed.kind !== 'ok') throw new Error('the shown words did not parse');
  const kit = await openBackupArchive(new Uint8Array(readFileSync(paths[0])), parsed.archiveKey, 'identity-kit');
  const history = await openBackupArchive(new Uint8Array(readFileSync(paths[1])), parsed.archiveKey, 'history');
  const kitTypes = new Set(kit.records.map((record) => record.ns));
  for (const ns of ['web:vodozemac-account', 'web:pickle-key', 'web:product-profile']) expect(kitTypes).toContain(ns);
  expect(kit.records.find((record) => record.ns === 'web:pickle-key')!.v.byteLength).toBe(32);
  expect(new TextDecoder().decode(kit.records.find((record) => record.ns === 'web:product-profile')!.v)).toContain('Backup Alice');
  const allTypes = [...kitTypes, ...history.records.map((record) => record.ns)];
  expect(allTypes.some((ns) => /session-index|vodozemac-session|outbox|device-lifecycle|backup-key/.test(ns))).toBe(false);
  expect(history.kind).toBe('history');
  // The files themselves never carry plain text.
  for (const download of downloads) expect(readFileSync((await download.path())!).includes(Buffer.from('Backup Alice'))).toBe(false);
  await a.close();
});
