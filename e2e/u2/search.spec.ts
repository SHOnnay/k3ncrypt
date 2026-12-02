import { test, expect } from '@playwright/test';
import { ROOMS, THEMES, openHarness } from './harness';

const NADIA = '44444444-4444-4444-8444-444444444444';
const at = (hours: number, minutes: number, daysAgo = 0) => new Date(Date.UTC(2026, 11, 2 - daysAgo, hours, minutes)).toISOString();
const descriptor = (roomId: string, label: string, updatedAt: number) => ({ version: 1, relationship: 'accepted', roomId, controlCapability: 'x', remoteAddress: `addr-${label}`, bootstrapState: 'ESTABLISHED', label, updatedAt });

/** Local history for each chat (read on this device only), plus Nadia who has no messages yet. */
const searchState = {
  conversations: [descriptor(ROOMS.mira, 'Mira', 3), descriptor(ROOMS.dad, 'Dad', 2), descriptor(ROOMS.reyna, 'Reyna', 1), descriptor(NADIA, 'Nadia', 0)],
  savedContactVerification: { [ROOMS.mira]: 'verified', [ROOMS.dad]: 'verified', [ROOMS.reyna]: 'unverified', [NADIA]: 'unverified' },
  messages: [
    { id: 'm1', sender: 'Mira', text: 'Sending it over now, encrypted, obviously 🙂', type: 'received', timestamp: at(9, 2) },
    { id: 'm2', sender: 'Mira', text: 'Nana asked about the contract again tonight, can you call her?', type: 'received', timestamp: at(21, 4) },
    { id: 'm3', sender: 'Sam', text: 'k3ncrypt-file-v1:nana-photo-reference', type: 'sent', timestamp: at(21, 6), delivery: 'accepted', relayAccepted: true },
  ],
  histories: {
    [ROOMS.dad]: [
      { id: 'd1', sender: 'Dad', text: 'Banana bread is in the oven, come home soon', type: 'received', timestamp: at(18, 30) },
      { id: 'd2', sender: 'Sam', text: 'Can you save me the end piece of the banana bread?', type: 'sent', timestamp: at(18, 41, 1) },
    ],
    [ROOMS.reyna]: [{ id: 'r1', sender: 'Reyna', text: 'The final draft of the contract is ready for you', type: 'received', timestamp: at(14, 5, 3) }],
  },
};

for (const theme of THEMES) {
  test(`search results in all groups, ${theme.label}`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await openHarness(page, theme.id, searchState as never);
    await page.getByRole('button', { name: 'Search chats' }).click();
    await page.getByRole('combobox', { name: 'Search names and messages' }).fill('na');
    const results = page.getByRole('listbox', { name: 'Search results' });
    await expect(results.getByRole('group', { name: /Chats/ }).getByRole('option')).toHaveCount(1);
    await expect(results.getByRole('group', { name: /Messages/ }).getByRole('option')).toHaveCount(4);
    await expect(results.getByRole('group', { name: /Contacts/ }).getByRole('option')).toHaveCount(1);
    await expect(results).not.toContainText('k3ncrypt-');
    await expect(page).toHaveScreenshot(`search-results-${theme.label}.png`);
    expect(errors).toEqual([]);
  });
}

test('search keyboard: arrows move, Enter opens, Escape clears then closes', async ({ page }) => {
  await openHarness(page, 'paper', searchState as never);
  await page.getByRole('button', { name: 'Search chats' }).click();
  const input = page.getByRole('combobox', { name: 'Search names and messages' });
  await input.fill('banana');
  await expect(page.getByRole('option')).toHaveCount(2);
  await input.press('ArrowDown');
  await input.press('ArrowDown');
  await expect(page.getByRole('option').nth(1)).toHaveAttribute('aria-selected', 'true');
  await input.press('ArrowUp');
  await expect(page.getByRole('option').nth(0)).toHaveAttribute('aria-selected', 'true');
  await input.press('Escape');
  await expect(input).toHaveValue('');
  await input.press('Escape');
  await expect(input).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Search chats' })).toBeFocused();
  await page.getByRole('button', { name: 'Search chats' }).click();
  await page.getByRole('combobox', { name: 'Search names and messages' }).fill('banana');
  await expect(page.getByRole('option')).toHaveCount(2);
  await page.keyboard.press('Enter');
  const opened = await page.evaluate(() => (window as any).__u2.args.filter((entry: unknown[]) => entry[0] === 'openConversation').map((entry: any) => entry[1][0]));
  expect(opened).toEqual(['22222222-2222-4222-8222-222222222222']);
});

test('a message result opens the chat and marks that message', async ({ page }) => {
  await openHarness(page, 'paper', searchState as never);
  await page.getByRole('button', { name: 'Search chats' }).click();
  await page.getByRole('combobox', { name: 'Search names and messages' }).fill('contract again');
  await page.getByRole('option').first().click();
  await expect(page.locator('#chat-container')).toBeVisible();
  await expect(page.locator('.message--found')).toContainText('Nana asked about the contract');
});

test('no results says so plainly', async ({ page }) => {
  await openHarness(page, 'paper', searchState as never);
  await page.getByRole('button', { name: 'Search chats' }).click();
  await page.getByRole('combobox', { name: 'Search names and messages' }).fill('zzqx');
  await expect(page.getByRole('status')).toContainText('No chats, messages or contacts match ‘zzqx’.');
});
