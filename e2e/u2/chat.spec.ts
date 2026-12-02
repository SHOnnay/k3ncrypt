import { test, expect } from '@playwright/test';
import { ROOMS, THEMES, openHarness } from './harness';

const FILE_REF_A = 'k3ncrypt-file-v2:aaaaaaaa';
const thread = [
  { id: 'm1', sender: 'Mira', text: 'Sending it over now, encrypted, obviously 🙂', type: 'received', timestamp: '2026-12-02T09:02:00.000Z' },
  { id: 'm2', sender: 'Sam', text: 'Protected file', type: 'sent', timestamp: '2026-12-02T09:03:00.000Z', delivery: 'accepted', relayAccepted: true, media: { kind: 'file', reference: FILE_REF_A, size: 245760 } },
  { id: 'm3', sender: 'Sam', text: 'x', type: 'sent', timestamp: '2026-12-02T09:03:30.000Z', callEvent: { id: 'c1', roomId: ROOMS.mira, direction: 'outgoing', mode: 'audio', outcome: 'completed', startedAt: 1, endedAt: 2, durationSeconds: 272 } },
  { id: 'm4', sender: 'Mira', text: 'Perfect, thank you 🙌', type: 'received', timestamp: '2026-12-02T09:04:00.000Z' },
  { id: 'm5', sender: 'Sam', text: 'OK', type: 'sent', timestamp: '2026-12-02T09:05:00.000Z', delivery: 'held' },
];
const state = {
  messages: thread,
  fileDetailsForReference: undefined,
};

for (const theme of THEMES) {
  test(`chat, ${theme.label}`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await openHarness(page, theme.id, state as never);
    await page.locator('.u2-row').first().click();
    await expect(page.locator('#chat-container')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Back to chats' })).toBeVisible();
    await expect(page.locator('.day-separator')).toHaveText('today');
    await expect(page).toHaveScreenshot(`chat-${theme.label}.png`);
    expect(errors).toEqual([]);
  });
}

test('Back goes from the chat to the list, and an unchecked contact shows a quiet caption instead of a check', async ({ page }) => {
  await openHarness(page, 'paper', { ...state, contactIdentity: { verification: 'unverified', changeStatus: 'unchanged', identityId: 'x' } } as never);
  await page.locator('.u2-row').first().click();
  await expect(page.locator('.chat-header__check')).toHaveCount(0);
  await expect(page.locator('.u2-pill--caption')).toHaveText('Not checked yet');
  await expect(page.locator('#chat-container')).toContainText('Check');
  await page.getByRole('button', { name: 'Back to chats' }).click();
  await expect(page.getByRole('main', { name: 'Chats' })).toBeVisible();
});
