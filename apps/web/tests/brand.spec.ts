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

test('every public page speaks KONX', async ({ page }) => {
  for (const path of [
    '/',
    '/how-it-works',
    '/models',
    '/contribute',
    '/faq',
    '/status',
    '/privacy',
    '/terms',
    '/security',
    '/docs/quickstart',
  ]) {
    await page.goto(path);
    const text = (await page.locator('body').innerText()).replaceAll('easyai.easyportal.live', '');
    expect(text).toContain('KONX');
    expect(text).not.toContain('EasyAI');
    expect(text).not.toContain('EASYAI');
  }
});
