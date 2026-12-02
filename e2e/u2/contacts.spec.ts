import { test, expect } from '@playwright/test';
import { ROOMS, THEMES, openHarness } from './harness';

const id = (n: number) => `${String(n).padStart(8, '0')}-4444-4444-8444-444444444444`;
const descriptor = (roomId: string, label: string, updatedAt = 1) => ({ version: 1, relationship: 'accepted', roomId, controlCapability: 'x', remoteAddress: `addr-${roomId}`, bootstrapState: 'ESTABLISHED', label, updatedAt });
const CHECKED = ['Abbu', 'Amara', 'Bilal', 'Dad', 'Farhan', 'Nadia', 'Tariq', 'Zoë', 'আম্মু'];
const UNCHECKED = ['Reyna', 'Sami', 'Uncle Jamal'];
const KABIR = id(50);
const RAFI = id(51);

/** Ten checked people (A–Z headers), three not checked, one changed security number and one expired invitation. */
const manyState = () => {
  const checked = CHECKED.map((name, n) => descriptor(id(n + 1), name));
  const unchecked = UNCHECKED.map((name, n) => descriptor(id(n + 20), name));
  const conversations = [descriptor(ROOMS.mira, 'Mira', 3), ...checked, ...unchecked, descriptor(KABIR, 'Kabir'), descriptor(RAFI, 'Rafi')];
  return {
    conversations,
    savedContactVerification: Object.fromEntries([[ROOMS.mira, 'verified'], ...checked.map((item) => [item.roomId, 'verified']), ...unchecked.map((item) => [item.roomId, 'unverified']), [KABIR, 'verified'], [RAFI, 'unknown']]),
    // Kabir's saved check says verified, but his security number changed: he must not show as checked.
    unavailableConversations: [{ roomId: KABIR, label: 'Kabir', code: 'PINNED_IDENTITY_CHANGED' }, { roomId: RAFI, label: 'Rafi', state: 'terminal', code: 'CONVERSATION_INVITATION_EXPIRED' }],
  };
};

const openContacts = async (page: import('@playwright/test').Page) => {
  await page.getByRole('button', { name: 'Contacts', exact: true }).click();
  await expect(page.getByRole('main', { name: 'Contacts' })).toBeVisible();
};

for (const theme of THEMES) {
  test(`contacts sections with A–Z, ${theme.label}`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await openHarness(page, theme.id, manyState() as never);
    await openContacts(page);
    const sections = page.locator('.contacts-section h2');
    await expect(sections).toHaveCount(3);
    await expect(sections.nth(0)).toContainText('Needs attention');
    await expect(sections.nth(1)).toContainText('Checked');
    await expect(sections.nth(2)).toContainText('Not checked yet');
    await expect(page.locator('.contacts-section--attention')).toContainText('Security number changed · check again');
    await expect(page.locator('.contacts-section--attention')).toContainText('Needs a new invitation');
    await expect(page.locator('.contacts-section--checked .contacts-letter').first()).toHaveText('A');
    await expect(page.locator('.contacts-section--unchecked .contacts-letter')).toHaveCount(0);
    // Kabir's number changed: never in Checked.
    await expect(page.locator('.contacts-section--checked')).not.toContainText('Kabir');
    // Call only for the open, checked, connected chat (Mira); nobody else gets a Call button.
    await expect(page.getByRole('button', { name: /^Call / })).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Call Mira' })).toBeVisible();
    await expect(page).toHaveScreenshot(`contacts-sections-${theme.label}.png`);
    expect(errors).toEqual([]);
  });

  test(`contacts empty, ${theme.label}`, async ({ page }) => {
    await openHarness(page, theme.id, { conversations: [], savedContactVerification: {}, unreadCounts: {}, mutedChats: [], chatList: {} } as never);
    await openContacts(page);
    await expect(page.getByRole('heading', { name: 'Your people will show up here' })).toBeVisible();
    await expect(page).toHaveScreenshot(`contacts-empty-${theme.label}.png`);
  });
}

test('contacts on a desktop window', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openHarness(page, 'paper', manyState() as never);
  await openContacts(page);
  await expect(page.locator('.contacts-section')).toHaveCount(3);
  await expect(page).toHaveScreenshot('contacts-desktop-light.png');
});

test('contacts filter as you type: nickname, accents, Bangla; no-match offers Invite', async ({ page }) => {
  await openHarness(page, 'paper', manyState() as never);
  await openContacts(page);
  const search = page.getByRole('searchbox', { name: 'Search contacts' });
  await search.fill('zoe');
  await expect(page.locator('.contact-row')).toHaveCount(1);
  await expect(page.locator('.contact-row')).toContainText('Zoë');
  await search.fill('আম্');
  await expect(page.locator('.contact-row')).toHaveCount(1);
  await search.fill('nobody here');
  await expect(page.getByRole('heading', { name: 'No contacts match ‘nobody here’' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(search).toHaveValue('');
  await expect(page.locator('.contacts-section')).toHaveCount(3);
});

test('row ⋯ menu works from the keyboard and holds Edit name, Archive and Remove', async ({ page }) => {
  await openHarness(page, 'paper', manyState() as never);
  await openContacts(page);
  const more = page.getByRole('button', { name: 'More actions for Reyna' });
  await more.focus();
  await page.keyboard.press('Enter');
  const menu = page.getByRole('menu', { name: 'Actions for Reyna' });
  await expect(menu.getByRole('menuitem')).toHaveCount(3);
  await expect(menu.getByRole('menuitem', { name: 'Edit name' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitem', { name: 'Archive conversation Reyna' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitem', { name: 'Remove contact Reyna' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(more).toBeFocused();
});

test('top actions open the existing invite and join screens', async ({ page }) => {
  await openHarness(page, 'paper', manyState() as never);
  await openContacts(page);
  await page.getByRole('button', { name: 'Invite someone' }).first().click();
  await expect(page.getByRole('heading', { name: 'Add a private contact' })).toBeVisible();
  await page.getByRole('button', { name: 'Contacts', exact: true }).click();
  await page.getByRole('button', { name: 'Paste invite link' }).click();
  await expect(page.getByRole('heading', { name: 'Join someone you trust' })).toBeVisible();
  await expect(page.locator('#channel-hash')).toBeFocused();
});

test('Message opens the chat', async ({ page }) => {
  await openHarness(page, 'paper', manyState() as never);
  await openContacts(page);
  await page.getByRole('button', { name: 'Message Dad' }).click();
  const calls = await page.evaluate(() => (window as any).__u2.args.filter((entry: unknown[]) => entry[0] === 'openConversation'));
  expect(calls).toHaveLength(1);
});

test('Scan QR applies once: Back returns to Contacts, and a later Join never starts the camera by itself', async ({ page }) => {
  await openHarness(page, 'paper', manyState() as never);
  await openContacts(page);
  await page.getByRole('button', { name: 'Scan QR' }).click();
  await expect(page.getByRole('heading', { name: 'Join someone you trust' })).toBeVisible();
  await page.locator('#back-btn').click();
  await expect(page.getByRole('main', { name: 'Contacts' })).toBeVisible();
  await page.getByRole('button', { name: 'Paste invite link' }).click();
  await expect(page.getByRole('heading', { name: 'Join someone you trust' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Scan invitation QR' })).toBeVisible();
  await expect(page.locator('video')).toHaveCount(0);
  await page.locator('#back-btn').click();
  await page.getByRole('button', { name: 'Chats', exact: true }).click();
  await page.getByRole('button', { name: 'New conversation' }).click();
  await page.getByRole('button', { name: 'I have an invitation' }).click();
  await expect(page.getByRole('button', { name: 'Scan invitation QR' })).toBeVisible();
  await expect(page.locator('video')).toHaveCount(0);
});

test('a changed security number offers Check again instead of Message or Call', async ({ page }) => {
  await openHarness(page, 'paper', manyState() as never);
  await openContacts(page);
  await expect(page.getByRole('button', { name: 'Check Kabir again' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Message Kabir' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Invite Rafi again' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Message Rafi' })).toHaveCount(0);
});
