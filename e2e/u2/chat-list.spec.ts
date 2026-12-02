import { test, expect } from '@playwright/test';
import { ROOMS, THEMES, openHarness } from './harness';

const listState = {
  messages: [{ id: 'm1', sender: 'Mira', text: 'Sending the contract', type: 'received', timestamp: '2026-12-02T21:28:00.000Z' }],
};

for (const theme of THEMES) {
  test(`chat list, ${theme.label}`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await openHarness(page, theme.id, listState);
    await expect(page.getByRole('main', { name: 'Chats' })).toBeVisible();
    await expect(page.locator('.u2-row')).toHaveCount(3);
    await expect(page.locator('.u2-row').first()).toContainText('Sending the contract');
    await expect(page).toHaveScreenshot(`chat-list-${theme.label}.png`);
    expect(errors).toEqual([]);
  });
}

test('Bugged filter chips use unread and muted data and line up with the avatars', async ({ page }) => {
  await openHarness(page, 'bugged', listState);
  const chips = page.getByRole('group', { name: 'Filter chats' });
  await expect(chips.getByRole('button', { name: 'unread 3' })).toBeVisible();
  const avatarLeft = (await page.locator('.u2-row .avatar').first().boundingBox())!.x;
  const chipBox = (await chips.getByRole('button', { name: 'all' }).boundingBox())!;
  expect(Math.abs(chipBox.x - avatarLeft)).toBeLessThanOrEqual(1);
  const second = (await chips.getByRole('button', { name: 'unread 3' }).boundingBox())!;
  expect(Math.round(second.x - (chipBox.x + chipBox.width))).toBe(8);
  await chips.getByRole('button', { name: 'unread 3' }).click();
  await expect(page.locator('.u2-row')).toHaveCount(2);
  await chips.getByRole('button', { name: 'muted' }).click();
  await expect(page.locator('.u2-row')).toHaveCount(1);
  await expect(page.locator('.u2-row')).toContainText('Reyna');
  await expect(page).toHaveScreenshot('chat-list-bugged-muted-filter.png');
});

test('search covers names and the open chat messages; mute dialog toggles the real setting', async ({ page }) => {
  await openHarness(page, 'paper', listState);
  await page.getByRole('button', { name: 'Search chats' }).click();
  await page.getByRole('textbox', { name: 'Search names and messages' }).fill('mi');
  await expect(page.locator('.u2-row')).toHaveCount(1);
  await expect(page).toHaveScreenshot('chat-list-search-light.png');
  await page.getByRole('button', { name: 'Close search' }).click();
  await page.locator('.u2-row').first().click({ button: 'right' });
  await expect(page.getByRole('dialog')).toContainText('Mute Mira?');
  await page.getByRole('button', { name: 'OK' }).click();
  expect(await page.evaluate(() => (window as any).__u2.calls)).toContain('setChatMuted');
  void ROOMS;
});

for (const theme of THEMES) {
  test(`mute dialog, ${theme.label}`, async ({ page }) => {
    await openHarness(page, theme.id, listState);
    await page.locator('.u2-row').first().click({ button: 'right' });
    await expect(page.getByRole('dialog')).toContainText('Mute Mira?');
    await expect(page).toHaveScreenshot(`mute-dialog-${theme.label}.png`);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test(`invite flow entry from the add button, ${theme.label}`, async ({ page }) => {
    await openHarness(page, theme.id, listState);
    if (theme.id === 'bugged') { await page.getByRole('button', { name: 'More options' }).click(); await page.getByRole('menuitem', { name: 'New conversation' }).click(); }
    else await page.getByRole('button', { name: 'New conversation' }).click();
    await expect(page.locator('#initial-actions')).toBeVisible();
    await expect(page).toHaveScreenshot(`invite-entry-${theme.label}.png`);
  });
}
