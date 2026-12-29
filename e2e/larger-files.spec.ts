import { test, expect, type Page } from '@playwright/test';
import { createHash } from 'crypto';
import { readFile } from 'fs/promises';
import { connectedPair, expectFileSent } from './usabilityHelpers';

/**
 * K3-209 D task 6, opt-in: needs the files cluster and the writer flag, so start it with
 * K3NCRYPT_FILES_STORE=split K3NCRYPT_FILES_RETENTION_CHOICE=on K3NCRYPT_FILES_MONGO_URI=mongodb://127.0.0.1:<port>
 * K3NCRYPT_FILES_MONGO_DB_NAME=<name>. The same variables reach the relay and the web build.
 */
const enabled = process.env.K3NCRYPT_FILES_RETENTION_CHOICE === 'on' && process.env.K3NCRYPT_FILES_STORE === 'split';
const MiB = 1024 * 1024; const DAY = 86_400_000;
const pick = async (page: Page, name: string, size: number) => {
  await page.locator('input[type=file]').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: Buffer.alloc(size, 7) });
  return page.getByRole('group', { name: 'File attachment draft' });
};
const sendFile = (page: Page) => page.getByRole('button', { name: 'Send file', exact: true }).click();
const creates = (page: Page) => { const seen: { retentionDays?: number; lifetime?: number }[] = []; page.on('response', async response => {
  if (!response.url().endsWith('/api/attachments/v2/create')) return;
  const asked = response.request().postDataJSON() as { retentionDays?: number }; const answer = await response.json().catch(() => ({})) as { createdAt?: number; expiresAt?: number };
  seen.push({ ...('retentionDays' in asked ? { retentionDays: asked.retentionDays } : {}), ...(answer.expiresAt ? { lifetime: answer.expiresAt - answer.createdAt! } : {}) });
}); return seen; };

test('a 20 MiB file kept 7 days reaches the contact; refused choices and a full quota are explained', async ({ browser }, testInfo) => {
  test.skip(!enabled, 'Needs the files cluster and the writer flag.');
  test.setTimeout(600_000); const { a, b, alice, bob } = await connectedPair(browser); const seen = creates(alice);
  let completed = 0; alice.on('response', response => { if (response.url().endsWith('/complete')) completed = Date.now(); });

  let draft = await pick(alice, 'small.bin', MiB); const keep = draft.getByLabel('Keep');
  await expect(keep).toHaveValue('1');
  for (const theme of ['paper', 'slate', 'bugged']) {
    await alice.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    await alice.screenshot({ path: testInfo.outputPath(`keep-${theme}.png`) });
  }
  await alice.setViewportSize({ width: 360, height: 740 }); await alice.screenshot({ path: testInfo.outputPath('keep-narrow.png') }); await alice.setViewportSize({ width: 1280, height: 720 });
  await sendFile(alice); await expectFileSent(alice);
  await expect(alice.locator('.message.sent.message--file').last()).toContainText('Delivered', { timeout: 60_000 });
  console.log('DELIVERED_AFTER_COMPLETE_MS', Date.now() - completed);
  expect(seen).toEqual([{ lifetime: DAY }]);

  // The relay refuses the choice once: the file still goes, for 1 day, and the sender is told.
  await alice.route('**/api/attachments/v2/create', async route => {
    if ('retentionDays' in (route.request().postDataJSON() as object)) return route.fulfill({ status: 409, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: '{"failure":"limits"}' });
    return route.continue();
  });
  draft = await pick(alice, 'refused.bin', 1000); await expect(draft.getByLabel('Keep')).toHaveValue('1'); await draft.getByLabel('Keep').selectOption('3');
  await sendFile(alice); await expectFileSent(alice);
  await expect(alice.locator('.composer-feedback')).toContainText('kept for 1 day');
  expect(seen.slice(1)).toEqual([{ retentionDays: 3 }, { lifetime: DAY }]); await alice.unroute('**/api/attachments/v2/create');

  draft = await pick(alice, 'large.bin', 20 * MiB); await draft.getByLabel('Keep').selectOption('7');
  await sendFile(alice); await expectFileSent(alice, 300_000); expect(seen[3]).toEqual({ retentionDays: 7, lifetime: 7 * DAY });
  await expect(bob.getByRole('button', { name: 'Download protected file', exact: true })).toHaveCount(3, { timeout: 60_000 });
  await bob.getByRole('button', { name: 'Download protected file', exact: true }).last().click();
  const save = bob.getByRole('link', { name: 'Save large.bin', exact: true }); await expect(save).toBeVisible({ timeout: 300_000 });
  const started = bob.waitForEvent('download'); await save.click(); const output = testInfo.outputPath('large.bin'); await (await started).saveAs(output);
  expect(createHash('sha256').update(await readFile(output)).digest('hex')).toBe(createHash('sha256').update(Buffer.alloc(20 * MiB, 7)).digest('hex'));

  // A new account may hold 25 MiB; the next file does not fit and the relay says when space frees.
  await pick(alice, 'too-much.bin', 10 * MiB); await sendFile(alice);
  await expect(alice.locator('.file-transfer-card')).toContainText('File space is full right now. Try again after', { timeout: 30_000 });
  await alice.screenshot({ path: testInfo.outputPath('quota.png') });
  await pick(alice, 'over.bin', 25 * MiB + 1); await expect(alice.locator('.composer-feedback')).toContainText('larger than the current 25 MiB limit');
  await a.close(); await b.close();
});
