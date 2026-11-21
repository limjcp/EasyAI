import { test, expect } from '@playwright/test';

test('the site shell is KONX', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('banner').getByRole('link', { name: 'KONX home' })).toBeVisible();
  await expect(page.getByRole('banner')).toContainText('KONX');
  await expect(page.getByRole('contentinfo')).toContainText('KONX');
  await expect(page).toHaveTitle(/KONX/);
  await expect(page.getByRole('banner')).not.toContainText('EasyAI');
  await expect(page.getByRole('contentinfo')).not.toContainText('EasyAI');
});
