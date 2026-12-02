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
    // Gap 1: every chat shows its last event and time, newest first; your own last message carries the relay tick.
    await expect(page.locator('.u2-row').nth(1)).toContainText('Dinner at 7? I will bring the dessert');
    await expect(page.locator('.u2-row').nth(2)).toContainText('Thanks, got it');
    await expect(page.locator('.u2-row').nth(2).locator('.u2-row__tick--sent')).toHaveCount(1);
    await expect(page.locator('.u2-row').getByText('Saved on this device')).toHaveCount(0);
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

test('search covers names and the open chat messages; mute dialog sets a timed mute', async ({ page }) => {
  await openHarness(page, 'paper', listState);
  await page.getByRole('button', { name: 'Search chats' }).click();
  await page.getByRole('combobox', { name: 'Search names and messages' }).fill('mi');
  await expect(page.locator('.u2-hit--chat')).toHaveCount(1);
  await expect(page).toHaveScreenshot('chat-list-search-light.png');
  await page.getByRole('button', { name: 'Close search' }).click();
  await page.locator('.u2-row').first().click({ button: 'right' });
  await expect(page.getByRole('dialog')).toContainText('Mute Mira?');
  await expect(page.getByRole('radio', { name: '8 hours' })).toBeChecked();
  await page.getByRole('radio', { name: '1 week' }).check();
  await page.getByRole('button', { name: 'OK' }).click();
  // A muted chat offers Unmute.
  await page.locator('.u2-row', { hasText: 'Reyna' }).click({ button: 'right' });
  await expect(page.getByRole('dialog')).toContainText('Muted. Choose a new length, or unmute.');
  await page.getByRole('button', { name: 'Unmute' }).click();
  const recorded = await page.evaluate(() => (window as any).__u2.args.filter((entry: unknown[]) => entry[0] === 'setChatMuted'));
  expect(recorded).toEqual([['setChatMuted', [ROOMS.mira, '1w']], ['setChatMuted', [ROOMS.reyna, 'off']]]);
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

test('an Always-muted chat keeps Always when Enter is pressed in the mute dialog', async ({ page }) => {
  await openHarness(page, 'paper', listState);
  await page.locator('.u2-row', { hasText: 'Reyna' }).click({ button: 'right' });
  await expect(page.getByRole('radio', { name: 'Always' })).toBeChecked();
  await expect(page.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const recorded = await page.evaluate(() => (window as any).__u2.args.filter((entry: unknown[]) => entry[0] === 'setChatMuted'));
  expect(recorded).toEqual([]);
});

test('mute dialog traps focus and returns it to the row; the Bugged menu closes on Escape and outside click', async ({ page }) => {
  await openHarness(page, 'bugged', listState);
  const row = page.locator('.u2-row').first();
  await row.click({ button: 'right' });
  const dialog = page.getByRole('dialog');
  await expect(page.getByRole('button', { name: 'OK' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('radio', { name: '8 hours' })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByRole('button', { name: 'OK' })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(row).toBeFocused();
  await page.getByRole('button', { name: 'More options' }).click();
  await expect(page.getByRole('menuitem', { name: 'New conversation' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: 'Settings' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await page.getByRole('button', { name: 'More options' }).click();
  await page.mouse.click(180, 500);
  await expect(page.getByRole('menu')).toHaveCount(0);
});

test('Calls tab keeps the call launch card and its reason visible on a phone', async ({ page }) => {
  await openHarness(page, 'paper', { isConnected: false });
  await page.getByRole('button', { name: 'Calls', exact: true }).click();
  await expect(page.locator('.call-launch-card')).toBeVisible();
  await expect(page.locator('.workspace-call-readiness')).toBeVisible();
});

test('leaving a chat with Back keeps it mounted so transfers and drafts survive', async ({ page }) => {
  await openHarness(page, 'paper', listState);
  await page.locator('.u2-row').first().click();
  await page.locator('#msg-input').fill('unsent draft');
  await page.getByRole('button', { name: 'Back to chats' }).click();
  await expect(page.locator('#chat-container')).toBeHidden();
  await page.locator('.u2-row').first().click();
  await expect(page.locator('#msg-input')).toHaveValue('unsent draft');
});
