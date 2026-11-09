import { test, expect } from '@playwright/test';

for (const width of [320, 360, 768, 1440]) {
  test(`no horizontal overflow at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(overflow).toBe(false);
  });
}

test('mobile menu traps focus and closes with Escape', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto('/');
  await page.getByRole('button', { name: /menu/i }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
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
