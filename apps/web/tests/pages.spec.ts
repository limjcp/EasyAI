import { test, expect } from '@playwright/test';

test('how it works shows both flows and honest limits', async ({ page }) => {
  await page.goto('/how-it-works');
  await expect(page.getByRole('heading', { name: /how a request moves/i })).toBeVisible();
  await expect(page.getByRole('tab', { name: /contribute capacity/i })).toBeVisible();
  await expect(page.getByText('What the network can’t do yet')).toBeVisible();
  await expect(page.getByText(/Windows only/i)).toBeVisible();
});

test('models marks planned models as planned', async ({ page }) => {
  await page.goto('/models');
  await expect(page.getByRole('heading', { name: /models on the network/i })).toBeVisible();
  await expect(page.getByText('LFM3-1.7B')).toBeVisible();
  await expect(page.getByText('Planned').first()).toBeVisible();
  await expect(page.getByText('Qwen3-32B')).toBeVisible();
  await expect(page.getByText('Live now').first()).toBeVisible();
});
