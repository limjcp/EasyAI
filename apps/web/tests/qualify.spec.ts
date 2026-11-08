import { test, expect } from '@playwright/test';

test('qualification shows a result or a manual path', async ({ page }) => {
  await page.goto('/contribute#qualify');
  await page.getByRole('button', { name: /start the check/i }).click();
  await expect(page.getByRole('heading', { name: /your result/i })).toBeVisible({ timeout: 25000 });
  await expect(page.getByText(/estimated/i).first()).toBeVisible();
});

test('unsupported browser has a manual route', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'gpu', { value: undefined });
    Object.defineProperty(navigator, 'hardwareConcurrency', { value: 0 });
  });
  await page.goto('/contribute#qualify');
  await page.getByRole('button', { name: /start the check/i }).click();
  await expect(page.getByText(/couldn’t finish|enter specs manually/i).first()).toBeVisible({
    timeout: 25000,
  });
});

test('cancel returns to pre-flight and says nothing was uploaded', async ({ page }) => {
  await page.goto('/contribute#qualify');
  await page.getByRole('button', { name: /start the check/i }).click();
  await page.getByRole('button', { name: /^cancel$/i }).click();
  const notice = page.locator('[data-qualify-notice]');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('Nothing was uploaded.');
});

test('live region stays outside the aria-busy panel while busy', async ({ page }) => {
  await page.goto('/contribute#qualify');
  await page.getByRole('button', { name: /start the check/i }).click();

  const panel = page.locator('[data-qualify-panel]');
  await expect(panel).toHaveAttribute('aria-busy', 'true');

  const announcer = page.locator('[data-qualify-announcer]');
  await expect(announcer).toHaveAttribute('role', 'status');
  await expect(announcer).toHaveAttribute('aria-live', 'polite');
  await expect(announcer).not.toBeEmpty();

  const placement = await page.evaluate(() => {
    const busyPanel = document.querySelector('[data-qualify-panel]');
    const liveRegion = document.querySelector('[data-qualify-announcer]');
    return {
      busy: busyPanel?.getAttribute('aria-busy') ?? null,
      insideBusy: Boolean(busyPanel && liveRegion && busyPanel.contains(liveRegion)),
    };
  });

  expect(placement.busy).toBe('true');
  expect(placement.insideBusy).toBe(false);

  await page.getByRole('button', { name: /^cancel$/i }).click();
});
