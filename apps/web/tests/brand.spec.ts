import { test, expect, type Page } from '@playwright/test';

async function bodyText(page: Page): Promise<string> {
  return (await page.locator('body').textContent()) ?? '';
}

/** Removes the one section allowed to mention legacy EasyAI. */
async function textOutside(page: Page, selector: string): Promise<string> {
  const legacy = (await page.locator(selector).textContent()) ?? '';
  return (await bodyText(page)).replace(legacy, '');
}

test('the site shell is KONX', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('banner').getByRole('link', { name: 'KONX.ai home' })).toBeVisible();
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
    '/status',
    '/privacy',
    '/terms',
    '/security',
    '/docs/quickstart',
    '/chat',
    '/404',
  ]) {
    await page.goto(path);
    const text = (await bodyText(page)).replaceAll('easyai.easyportal.live', '');
    expect(text).toContain('KONX');
    expect(text).not.toContain('EasyAI');
    expect(text).not.toContain('EASYAI');
  }
});

test('upgrade pages keep EasyAI only in the legacy migration instructions', async ({ page }) => {
  await page.goto('/download');
  await expect(
    page.getByRole('heading', { level: 1, name: 'Run KONX Worker on your PC.' }),
  ).toBeVisible();
  await expect(page.getByRole('banner')).not.toContainText('EasyAI');
  await expect(page.getByRole('contentinfo')).not.toContainText('EasyAI');
  expect(await textOutside(page, '#upgrade')).not.toContain('EasyAI');

  await page.goto('/faq');
  await expect(page.getByRole('heading', { level: 1, name: /questions, answered plainly/i })).toBeVisible();
  await expect(page.getByRole('banner')).not.toContainText('EasyAI');
  await expect(page.getByRole('contentinfo')).not.toContainText('EasyAI');
  expect(await textOutside(page, '#how-do-i-uninstall')).not.toContain('EasyAI');
});

test('public brand assets use the KONX accessible name', async ({ page, request }) => {
  const favicon = await request.get('/favicon.svg');
  expect(favicon.ok()).toBe(true);
  const svg = await favicon.text();
  expect(svg).toContain('aria-label="KONX"');
  expect(svg).not.toContain('EasyAI');

  await page.goto('/');
  await expect(page.locator('link[rel="icon"][href="/favicon.svg"]')).toHaveCount(1);
});
