import { test, expect } from '@playwright/test';

test('FAQ answers the credit and privacy questions honestly', async ({ page }) => {
  await page.goto('/faq');
  await expect(page.getByRole('heading', { name: /questions, answered plainly/i })).toBeVisible();
  await page.getByText('Do I earn credits?').click();
  await expect(page.getByText(/not live in this release/i)).toBeVisible();
  await page.getByText('Can workers see my data?').click();
  await expect(page.getByText(/assigned worker sees the prompt/i)).toBeVisible();
});

test('worker install docs explain the EasyAI upgrade order', async ({ page }) => {
  await page.goto('/docs/worker/install');
  const text = (await page.locator('body').textContent()) ?? '';

  expect(text).toContain('Upgrading from EasyAI Worker');
  expect(text).toContain('Install KONX while EasyAI Worker is still installed');
  expect(text).toMatch(/do\s+not delete %APPDATA%\\EasyAI manually/);
  expect(text).toContain('Close EasyAI Worker, then open KONX once');
  expect(text).toContain('KONX Credits tab shows the same balance and worker');
  expect(text).toContain('Only then uninstall EasyAI Worker');
  expect(text).toContain('macOS, install the KONX DMG');
  expect(text).toContain('old EasyAI uninstaller removes its local wallet data');
});

test('FAQ uninstall answer warns about the legacy EasyAI wallet data', async ({ page }) => {
  await page.goto('/faq');
  const uninstall = page.locator('#how-do-i-uninstall');
  await uninstall.getByText('How do I uninstall?').click();
  await expect(uninstall).toContainText(/EasyAI uninstaller removes the legacy wallet data/i);
  await expect(uninstall).toContainText(/%APPDATA%\\EasyAI/i);
  await expect(uninstall).toContainText(/open KONX first/i);
  await expect(uninstall).toContainText(/only then uninstall EasyAI/i);
});

test('FAQ describes KONX credits as internal and non-spendable', async ({ page }) => {
  await page.goto('/faq');
  const credits = page.locator('#are-credits-live');
  await credits.getByText('Are credits live?').click();
  await expect(credits).toContainText(/visible in the worker app’s KONX Credits tab/i);
  await expect(credits).toContainText(/cannot be spent, transferred, or cashed out/i);
  await expect(credits).toContainText(/not \$KONX/i);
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
