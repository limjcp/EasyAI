import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const TOKEN = 'enr_publicbetatesttoken0000000000000000';
const EXPIRES_AT = '2026-11-15T14:32:00.000Z';

async function mockEnrollment(
  page: Page,
  status: number,
  body: unknown,
): Promise<void> {
  await page.route('**/v1/worker/enroll-token', (route) =>
    route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify(body),
    }),
  );
}

test('download page shows both platforms, beta expiry, and unsigned warnings', async ({
  page,
}) => {
  await page.goto('/download');

  await expect(
    page.getByRole('heading', { level: 1, name: 'Run EasyAI on your PC.' }),
  ).toBeVisible();

  const beta = page.getByRole('complementary', {
    name: /control plane is deleted on 22 November 2026/i,
  });
  await expect(beta).toBeVisible();
  await expect(beta).toContainText(/temporary public beta/i);
  await expect(beta).toContainText(/Unsigned — SmartScreen will warn/i);

  const windows = page.locator('#windows');
  await expect(windows.getByRole('heading', { name: 'Windows 10/11 x64' })).toBeVisible();
  await expect(windows.getByRole('link', { name: 'Download installer' })).toHaveAttribute(
    'href',
    '/downloads/EasyAI-Worker-Setup.exe',
  );
  await expect(windows.getByRole('link', { name: 'SHA-256 checksum' })).toHaveAttribute(
    'href',
    '/downloads/EasyAI-Worker-Setup.exe.sha256',
  );
  await expect(windows.getByText(/Unsigned build — SmartScreen will warn/i)).toBeVisible();

  const mac = page.locator('#macos');
  await expect(mac.getByRole('heading', { name: 'macOS 11 Big Sur+' })).toBeVisible();
  await expect(mac).toContainText(/Apple Silicon and Intel/i);
  await expect(mac).toContainText(/release link will appear here/i);
  await expect(mac).toContainText(/signed and notarized when the Apple signing secrets/i);

  await expect(page.locator('a[href*=".dmg"]')).toHaveCount(0);
});

test('a token request shows the token, expiry, and announces copied', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await mockEnrollment(page, 201, { token: TOKEN, expiresAt: EXPIRES_AT });

  await page.goto('/download#token');
  await page.getByRole('button', { name: 'Get enrollment token' }).click();

  const tokenField = page.getByLabel('Enrollment token', { exact: true });
  await expect(tokenField).toHaveValue(TOKEN);
  await expect(tokenField).toBeFocused();
  await expect(page.locator('time[data-enroll-expiry]')).toHaveAttribute(
    'datetime',
    EXPIRES_AT,
  );
  await expect(page.locator('#enroll-expiry')).toContainText(/expires/i);
  await expect(page.locator('[data-enroll-status]')).toContainText(/shown once/i);

  const copy = page.getByRole('button', { name: 'Copy enrollment token' });
  await copy.click();

  await expect(page.getByRole('button', { name: 'Copied enrollment token' })).toBeVisible();
  await expect(page.locator('[data-enroll-status]')).toHaveText('Copied');
  await expect(page.locator('#enroll-privacy')).toContainText('Shown once. Do not share it.');

  const storedKeys = await page.evaluate(() =>
    Object.keys(localStorage).filter((key) =>
      (localStorage.getItem(key) ?? '').includes('enr_'),
    ),
  );
  const clipboard = await page.evaluate(() => navigator.clipboard.readText());

  expect(clipboard).toBe(TOKEN);
  expect(storedKeys).toEqual([]);
});

for (const scenario of [
  {
    status: 429,
    code: 'RATE_LIMITED',
    message: /too many tokens requested from this network/i,
  },
  {
    status: 503,
    code: 'ENROLL_UNAVAILABLE',
    message: /enrollment is temporarily unavailable/i,
  },
]) {
  test(`token ${scenario.status} shows a specific message and a retry`, async ({ page }) => {
    await mockEnrollment(page, scenario.status, { error: { code: scenario.code } });

    await page.goto('/download#token');
    await page.getByRole('button', { name: 'Get enrollment token' }).click();

    const alert = page.getByRole('alert');
    await expect(alert).toContainText(scenario.message);
    await expect(alert).toBeFocused();
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  });
}

test('a failed token request keeps the panel usable and retries', async ({ page }) => {
  await page.route('**/v1/worker/enroll-token', (route) =>
    route.fulfill({ status: 503, body: 'unavailable' }),
  );

  await page.goto('/download#token');
  await page.getByRole('button', { name: 'Get enrollment token' }).click();
  await expect(page.getByRole('alert')).toContainText(/temporarily unavailable/i);

  await page.unroute('**/v1/worker/enroll-token');
  await mockEnrollment(page, 201, { token: TOKEN, expiresAt: EXPIRES_AT });

  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByLabel('Enrollment token', { exact: true })).toHaveValue(TOKEN);
  await expect(page.getByRole('alert')).toBeHidden();
});

test('page content never shows an API key', async ({ page }) => {
  await page.goto('/download');
  await expect(page.locator('body')).not.toContainText('oc_sk_');
});

for (const path of ['/', '/download']) {
  test(`primary nav links to Download on ${path}`, async ({ page }) => {
    await page.goto(path);

    const nav = page.getByRole('navigation', { name: 'Primary' }).first();
    const link = nav.getByRole('link', { name: 'Download', exact: true });

    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute('href', '/download');
  });
}

for (const width of [320, 360, 768, 1440]) {
  test(`download page has no horizontal overflow at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/download');

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(overflow).toBe(false);
  });
}

test('download page has no axe violations', async ({ page }) => {
  await page.goto('/download');
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations).toEqual([]);
});
