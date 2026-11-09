import { test, expect } from '@playwright/test';

test('FAQ answers the credit and privacy questions honestly', async ({ page }) => {
  await page.goto('/faq');
  await expect(page.getByRole('heading', { name: /questions, answered plainly/i })).toBeVisible();
  await page.getByText('Do I earn credits?').click();
  await expect(page.getByText(/not live in this release/i)).toBeVisible();
  await page.getByText('Can workers see my data?').click();
  await expect(page.getByText(/assigned worker sees the prompt/i)).toBeVisible();
});

test('legal pages exist and 404 is useful', async ({ page }) => {
  for (const path of ['/privacy', '/terms', '/security']) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  }
  const response = await page.goto('/not-a-page');
  expect(response?.status()).toBe(404);
  await expect(page.getByText(/that page isn’t here/i)).toBeVisible();
});
