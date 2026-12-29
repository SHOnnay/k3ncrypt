import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { connectedPair } from './usabilityHelpers';

// K3-109. The bundle under test is build "aaaaaaaaaaaa" (playwright.config.ts); these tests choose what the relay says.
test.use({ launchOptions: { args: ['--mute-audio', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] } });
const own = 'a'.repeat(12), next = 'b'.repeat(12), later = 'c'.repeat(12);

const relayBuild = async (context: BrowserContext, first?: string) => {
  const relay = { id: first, asked: 0 };
  await context.route('**/api/version', async (route) => {
    relay.asked += 1;
    await route.fulfill({ json: { latest: { versionCode: 1, versionName: 'x' }, ...(relay.id ? { buildId: relay.id } : {}) }, headers: { 'access-control-allow-origin': '*' } });
  });
  return relay;
};
const notice = (page: Page) => page.getByTestId('update-notice');
/** The tab is shown again. Checks are at most one in 10 seconds. */
const showTab = async (page: Page) => { await page.waitForTimeout(10_100); await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); };

test('asks once, reloads only on the button, and does not ask again when the same old page comes back', async ({ page, context }) => {
  test.setTimeout(120_000);
  const relay = await relayBuild(context, next);
  let loads = 0; page.on('load', () => { loads += 1; });
  await page.goto('/');
  await expect(notice(page)).toContainText('K3NCRYPT was updated. Reload this page to use the current version.');
  await page.waitForTimeout(3_000); expect(loads).toBe(1);
  const asked = relay.asked;
  await notice(page).getByRole('button', { name: 'Reload', exact: true }).click();
  await expect.poll(() => loads).toBe(2);
  await expect.poll(() => relay.asked).toBeGreaterThan(asked);
  await page.waitForTimeout(2_000); await expect(notice(page)).toHaveCount(0); expect(loads).toBe(2);
  relay.id = later; await showTab(page);
  await expect(notice(page)).toBeVisible();
  await notice(page).getByRole('button', { name: 'Not now', exact: true }).click();
  await expect(notice(page)).toHaveCount(0);
});

for (const [name, id] of [['the same build', own], ['an old relay without a build id', undefined]] as const) test(`stays silent with ${name}`, async ({ page, context }) => {
  const relay = await relayBuild(context, id);
  await page.goto('/');
  await expect.poll(() => relay.asked).toBeGreaterThan(0);
  await page.waitForTimeout(1_000); await expect(notice(page)).toHaveCount(0);
});

test('a connecting chat checks too; a draft, a chosen file and a call keep the notice away', async ({ browser }) => {
  test.setTimeout(240_000);
  const { a, b, alice, bob } = await connectedPair(browser);
  const relay = await relayBuild(a, next);
  // No tab event here: opening the chat again connects it to the relay.
  await alice.reload();
  await expect(notice(alice)).toBeVisible(); // checked at start
  const before = relay.asked;
  await alice.getByRole('button', { name: 'Unlock this device', exact: true }).click();
  await alice.locator('input[type=password]').fill('alpha-family-existing-account-2026');
  await alice.getByRole('button', { name: 'Unlock account', exact: true }).click();
  await expect(alice.locator('.chat-header')).toContainText('Bob', { timeout: 30_000 });
  await expect.poll(() => relay.asked, { timeout: 20_000 }).toBeGreaterThan(before);
  await expect(notice(alice)).toBeVisible();

  await alice.locator('#msg-input').fill('not sent yet'); await expect(notice(alice)).toHaveCount(0);
  await alice.locator('#msg-input').fill(''); await expect(notice(alice)).toBeVisible();

  await alice.locator('input[type=file]').first().setInputFiles({ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
  await expect(notice(alice)).toHaveCount(0);
  await alice.getByRole('button', { name: 'Remove attachment', exact: true }).click();
  await expect(notice(alice)).toBeVisible();

  // An upload that is under way.
  let release: () => void = () => undefined; const blocked = new Promise<void>((done) => { release = done; });
  let uploading = false;
  await alice.route('**/api/attachments/v2/**', async (route) => { uploading = true; await blocked; await route.continue(); });
  await alice.locator('input[type=file]').first().setInputFiles({ name: 'b.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
  await alice.getByRole('button', { name: 'Send file', exact: true }).click();
  await expect.poll(() => uploading).toBe(true);
  await expect(alice.locator('.file-transfer-card')).toBeVisible();
  await expect(notice(alice)).toHaveCount(0);
  release();
  await expect(alice.locator('.message.sent.message--file')).toHaveCount(1, { timeout: 30_000 });
  await expect(notice(alice)).toBeVisible();

  await alice.getByRole('button', { name: 'Calls', exact: true }).click();
  await alice.getByRole('button', { name: 'Start audio call', exact: true }).click();
  await expect(notice(alice)).toHaveCount(0);
  await bob.getByRole('button', { name: 'Accept call', exact: true }).click({ timeout: 30_000 });
  await expect(alice.locator('#call-status')).toHaveText('Connected', { timeout: 30_000 });
  await showTab(alice); await alice.waitForTimeout(1_000); await expect(notice(alice)).toHaveCount(0);
  await alice.getByRole('button', { name: 'End call', exact: true }).click();
  await expect(notice(alice)).toBeVisible({ timeout: 20_000 });
  await a.close(); await b.close();
});
