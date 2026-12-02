import { test, expect } from '@playwright/test';
import { ROOMS, THEMES, openHarness } from './harness';

const at = (hours: number, minutes: number) => new Date(Date.UTC(2026, 11, 2, hours, minutes)).toISOString();
const entry = (id: string, roomId: string, name: string, mode: 'audio' | 'video', outcome: string, direction: string, durationSeconds?: number) =>
  ({ id, roomId, name, timestamp: at(16, 0), event: { mode, outcome, direction, ...(durationSeconds !== undefined ? { durationSeconds } : {}) } });
const state = {
  savedContactVerification: { [ROOMS.mira]: 'verified', [ROOMS.dad]: 'verified', [ROOMS.reyna]: 'unverified' },
  callHistory: [
    entry('a', ROOMS.mira, 'Mira', 'audio', 'completed', 'incoming', 90),
    entry('b', ROOMS.dad, 'Dad', 'video', 'missed', 'incoming'),
    entry('c', ROOMS.reyna, 'Reyna', 'audio', 'canceled', 'outgoing'),
  ],
};

for (const theme of THEMES) {
  test(`contacts, ${theme.label}`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await openHarness(page, theme.id, state as never);
    await page.getByRole('button', { name: 'Contacts', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Contacts' })).toBeVisible();
    await expect(page).toHaveScreenshot(`contacts-${theme.label}.png`);
    expect(errors).toEqual([]);
  });

  test(`calls tab, ${theme.label}`, async ({ page }) => {
    await openHarness(page, theme.id, state as never);
    await page.getByRole('button', { name: 'Calls', exact: true }).click();
    await expect(page.locator('.call-history-row')).toHaveCount(3);
    await expect(page).toHaveScreenshot(`calls-${theme.label}.png`);
  });

  test(`settings overview, ${theme.label}`, async ({ page }) => {
    await openHarness(page, theme.id, state as never);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();
    await expect(page).toHaveScreenshot(`settings-${theme.label}.png`);
  });
}

test('Calls tab Missed filter shows only missed calls', async ({ page }) => {
  await openHarness(page, 'paper', state as never);
  await page.getByRole('button', { name: 'Calls', exact: true }).click();
  await page.getByRole('button', { name: 'Missed', exact: true }).click();
  await expect(page.locator('.call-history-row')).toHaveCount(1);
  await expect(page.locator('.call-history-row')).toContainText('Dad');
});

test('Back goes up one level: settings page, then Settings, then the screen before; a tab goes back to Chats', async ({ page }) => {
  await openHarness(page, 'paper', state as never);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: /Appearance/ }).click();
  await expect(page.getByRole('dialog', { name: 'Appearance' })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('main', { name: 'Chats' })).toBeVisible();
  await page.getByRole('button', { name: 'Contacts', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Contacts' })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('main', { name: 'Chats' })).toBeVisible();
  await page.locator('.u2-row').first().click();
  await expect(page.locator('#chat-container')).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('main', { name: 'Chats' })).toBeVisible();
});
