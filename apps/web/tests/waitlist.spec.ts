import { test, expect } from '@playwright/test';

test('waitlist validates and confirms without leaving the page', async ({ page }) => {
  await page.route('**/v1/waitlist', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }));
  await page.goto('/contribute#invite');
  await page.getByLabel('Email', { exact: true }).fill('person@example.com');
  await page.getByLabel(/API access|Contributing|Both/).selectOption('api');
  await page.getByLabel(/email me about easyai/i).check();
  await page.getByRole('button', { name: /request an invite/i }).click();
  await expect(page.getByText(/you’re on the list/i)).toBeVisible();
  await expect(page.locator('[data-waitlist-success-title]')).toBeFocused();

  const success = page.locator('[data-waitlist-success]');
  const panelStyle = await success.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      backgroundColor: style.backgroundColor,
      borderLeftWidth: style.borderLeftWidth,
      paddingTop: style.paddingTop,
    };
  });
  expect(panelStyle.borderLeftWidth).toBe('3px');
  expect(panelStyle.paddingTop).toBe('20px');
  expect(panelStyle.backgroundColor).not.toBe('rgba(0, 0, 0, 0)');

  const titleFont = await page
    .locator('[data-waitlist-success-title]')
    .evaluate((element) => getComputedStyle(element).fontFamily);
  expect(titleFont.toLowerCase()).toContain('archivo');
});
