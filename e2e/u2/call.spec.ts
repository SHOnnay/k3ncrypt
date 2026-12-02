import { test, expect } from '@playwright/test';
import { ROOMS, THEMES, openHarness } from './harness';

const callState = (extra: Record<string, unknown> = {}) => ({
  callActive: true, callLifecycleState: 'connected', callStatus: 'Connected', callMediaMode: 'audio', isIncomingCall: false,
  activeCallRoomId: ROOMS.mira, microphoneMuted: false, cameraEnabled: false, callError: undefined, ...extra,
});

for (const theme of THEMES) {
  test(`call screen, ${theme.label}`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await openHarness(page, theme.id, callState(), {}, { ticking: true });
    await expect(page.locator('.call-info')).toBeVisible();
    await page.clock.runFor(134_000);
    await expect(page.locator('#call-duration')).toContainText('02:14');
    await expect(page.locator('#call-status')).toHaveText('Connected');
    await expect(page.getByRole('button', { name: 'End call' })).toBeVisible();
    await expect(page).toHaveScreenshot(`call-${theme.label}.png`);
    expect(errors).toEqual([]);
  });
}

test('call screen: muted state is pressed, the lock note appears only for a checked contact', async ({ page }) => {
  await openHarness(page, 'bugged', callState({ microphoneMuted: true, contactIdentity: { verification: 'unverified', changeStatus: 'unchanged', identityId: 'x' } }));
  await expect(page.getByRole('button', { name: 'Unmute microphone' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.call-kicker')).toHaveText('Private audio call');
  await openHarness(page, 'bugged', callState());
  await expect(page.locator('.call-kicker')).toHaveText('Private audio call, checked contact');
});

// The check status in a call belongs to the call's own room, not to whichever chat is open.
test('call for another room: no "checked contact" from the open chat identity', async ({ page }) => {
  await openHarness(page, 'bugged', callState({ activeCallRoomId: ROOMS.dad, savedContactVerification: { [ROOMS.mira]: 'verified', [ROOMS.dad]: 'unverified' } }));
  await expect(page.locator('.call-kicker')).toHaveText('Private audio call');
  await openHarness(page, 'bugged', callState({ activeCallRoomId: ROOMS.dad, savedContactVerification: { [ROOMS.mira]: 'unverified', [ROOMS.dad]: 'verified' } }));
  await expect(page.locator('.call-kicker')).toHaveText('Private audio call, checked contact');
});
