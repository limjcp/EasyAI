import { test, expect } from '@playwright/test';

test('every docs page has the invite-only callout', async ({ page }) => {
  const paths = [
    '/docs/quickstart', '/docs/api/authentication', '/docs/api/chat-completions',
    '/docs/api/streaming', '/docs/api/models', '/docs/api/errors',
    '/docs/worker/install', '/docs/worker/limits', '/docs/worker/troubleshooting'
  ];
  for (const path of paths) {
    await page.goto(path);
    await expect(page.getByText(/access is invite-only/i).first()).toBeVisible();
  }
});

test('quickstart uses a key placeholder, not a fake key', async ({ page }) => {
  await page.goto('/docs/quickstart');
  await expect(page.getByText('$EASYAI_API_KEY').first()).toBeVisible();
  await expect(page.locator('body')).not.toContainText('oc_sk_');
});
