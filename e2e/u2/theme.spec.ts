import { test, expect } from '@playwright/test';
import { THEMES, openHarness } from './harness';

for (const theme of THEMES) {
  test(`settings appearance, ${theme.label}`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await openHarness(page, theme.id);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: /Appearance/ }).click();
    await expect(page.getByRole('radiogroup', { name: 'Choose appearance' })).toBeVisible();
    await expect(page).toHaveScreenshot(`settings-appearance-${theme.label}.png`);
    expect(errors).toEqual([]);
  });
}
