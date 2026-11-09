import { test, expect } from '@playwright/test';

test('FAQ answers the credit and privacy questions honestly', async ({ page }) => {
  await page.goto('/faq');
  await expect(page.getByRole('heading', { name: /questions, answered plainly/i })).toBeVisible();
  await page.getByText('Do I earn credits?').click();
  await expect(page.getByText(/not live in this release/i)).toBeVisible();
  await page.getByText('Can workers see my data?').click();
  await expect(page.getByText(/assigned worker sees the prompt/i)).toBeVisible();
});

test('legal pages exist, are drafts, and are noindex', async ({ page }) => {
  for (const path of ['/privacy', '/terms', '/security']) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/);
    await expect(page.locator('[role="note"]')).toContainText(/draft for review/i);
  }
});

test('404 is useful and links back', async ({ page }) => {
  const response = await page.goto('/not-a-page');
  expect(response?.status()).toBe(404);
  await expect(page.getByText(/that page isn’t here/i)).toBeVisible();

  const main = page.getByRole('main');
  const links = [
    { name: /^Home\b/, href: '/' },
    { name: /^Docs\b/, href: '/docs' },
    { name: /^Models\b/, href: '/models' },
    { name: /^Status\b/, href: '/status' },
  ];

  for (const link of links) {
    await expect(main.getByRole('link', { name: link.name })).toHaveAttribute(
      'href',
      link.href,
    );
  }
});
