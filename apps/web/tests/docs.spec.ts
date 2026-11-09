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

test('quickstart exposes code tabs and copies the selected example', async ({ page }) => {
  await page.goto('/docs/quickstart');

  const block = page.locator('.code-block').first();
  await expect(block.getByRole('tab', { name: 'cURL' })).toBeVisible();
  await expect(block.getByRole('tab', { name: 'Python' })).toBeVisible();
  await expect(block.getByRole('tab', { name: 'JavaScript' })).toBeVisible();

  await block.getByRole('tab', { name: 'JavaScript' }).click();
  await expect(block.locator('[data-code-panel]:not([hidden]) code')).toContainText('fetch(');

  const copy = block.getByRole('button', { name: 'Copy code example' });
  await expect(copy).toBeVisible();
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await copy.click();
  await expect(block.getByRole('status')).toHaveText('Copied');
});

test('troubleshooting says revoke depends on the control plane', async ({ page }) => {
  await page.goto('/docs/worker/troubleshooting');
  await expect(
    page.getByText(/revoke requires the control plane/i).first(),
  ).toBeVisible();
});
