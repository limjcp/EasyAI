import { test, expect } from '@playwright/test';

for (const width of [320, 360, 768, 1440]) {
  test(`no horizontal overflow at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(overflow).toBe(false);
  });
}

test('mobile menu traps focus and restores it with Escape', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto('/');

  const trigger = page.getByRole('button', { name: 'Open menu', exact: true });
  const dialog = page.getByRole('dialog');
  const close = dialog.getByRole('button', { name: 'Close menu', exact: true });
  const lastLink = dialog.getByRole('link', { name: /download the worker/i });

  await trigger.click();
  await expect(dialog).toBeVisible();
  await expect(close).toBeFocused();

  await page.keyboard.press('Shift+Tab');
  await expect(lastLink).toBeFocused();

  await page.keyboard.press('Tab');
  await expect(close).toBeFocused();

  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
});

test('reduced motion disables animations and smooth scrolling', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');

  const motion = await page.evaluate(() => {
    const hero = document.querySelector('.hero__copy > *');
    const chip = document.querySelector('.status-chip__dot');
    const duration = (element: Element | null): number => {
      if (!element) return 0;
      return Number.parseFloat(getComputedStyle(element).animationDuration) || 0;
    };

    return {
      heroSeconds: duration(hero),
      chipSeconds: duration(chip),
      scrollBehavior: getComputedStyle(document.documentElement).scrollBehavior,
    };
  });

  expect(motion.heroSeconds).toBeLessThanOrEqual(0.01);
  expect(motion.chipSeconds).toBeLessThanOrEqual(0.01);
  expect(motion.scrollBehavior).toBe('auto');
});
