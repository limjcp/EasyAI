import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const TOKEN = 'enr_Ab3dE5gH7jK9mN1pQ3sT5vW7xY9zA1bC';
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

test('download page shows both platforms, ongoing beta, and unsigned warnings', async ({
  page,
}) => {
  await page.goto('/download');

  await expect(
    page.getByRole('heading', { level: 1, name: 'Run KONX Worker on your PC.' }),
  ).toBeVisible();
  await expect(page.locator('body')).toContainText('KONX Worker');
  await expect(page.locator('body')).toContainText('This is a public beta');
  await expect(page.locator('body')).not.toContainText('deleted on');
  await expect(page.locator('body')).not.toContainText('shutdown date');
  await expect(
    page.getByText('How do I keep my credits after reinstalling?'),
  ).toBeVisible();

  const beta = page.getByRole('complementary', {
    name: /this is a public beta/i,
  });
  await expect(beta).toBeVisible();
  await expect(beta).toContainText(/Workers can connect/i);
  await expect(beta).toContainText(/Unsigned — SmartScreen will warn/i);

  await expect(
    page.getByText('Windows 10/11 x64 · macOS 11 Big Sur+', { exact: true }),
  ).toBeVisible();

  const windows = page.locator('#windows');
  await expect(windows.getByRole('heading', { name: 'Windows 10/11 x64' })).toBeVisible();
  await expect(windows).toContainText('Public beta');
  await expect(windows.getByText('Available')).toHaveCount(0);
  await expect(windows.locator('a[href="https://github.com/limjcp/EasyAI/releases/latest/download/KONX-Worker-Setup.exe"]')).toHaveCount(1);
  await expect(windows.getByRole('link', { name: 'Download installer' })).toHaveAttribute(
    'href',
    'https://github.com/limjcp/EasyAI/releases/latest/download/KONX-Worker-Setup.exe',
  );
  await expect(windows.locator('a[href="https://github.com/limjcp/EasyAI/releases/latest/download/KONX-Worker-Setup.exe.sha256"]')).toHaveCount(1);
  await expect(windows.getByRole('link', { name: 'SHA-256 checksum' })).toHaveAttribute(
    'href',
    'https://github.com/limjcp/EasyAI/releases/latest/download/KONX-Worker-Setup.exe.sha256',
  );
  await expect(windows.locator('a[href="/downloads/EasyAI-Worker-Setup.exe"]')).toHaveCount(0);
  await expect(page.locator('a[href*="EasyAI-Worker"]')).toHaveCount(0);
  await expect(windows.getByText(/Unsigned build — SmartScreen will warn/i)).toBeVisible();

  const mac = page.locator('#macos');
  await expect(mac.getByRole('heading', { name: 'macOS 11 Big Sur+' })).toBeVisible();
  await expect(mac).toContainText(/Apple Silicon and Intel/i);
  await expect(mac).toContainText('Signed & notarized');
  await expect(
    mac.locator('a[href="https://github.com/limjcp/EasyAI/releases/latest/download/KONX-Worker-macOS-arm64.dmg"]'),
  ).toHaveCount(1);
  await expect(mac.getByRole('link', { name: 'Download Apple Silicon DMG' })).toHaveAttribute(
    'href',
    'https://github.com/limjcp/EasyAI/releases/latest/download/KONX-Worker-macOS-arm64.dmg',
  );
  await expect(
    mac.locator('a[href="https://github.com/limjcp/EasyAI/releases/latest/download/KONX-Worker-macOS-arm64.dmg.sha256"]'),
  ).toHaveCount(1);
  await expect(
    mac.locator('a[href="https://github.com/limjcp/EasyAI/releases/latest/download/KONX-Worker-macOS-x64.dmg"]'),
  ).toHaveCount(1);
  await expect(mac.getByRole('link', { name: 'Download Intel DMG' })).toHaveAttribute(
    'href',
    'https://github.com/limjcp/EasyAI/releases/latest/download/KONX-Worker-macOS-x64.dmg',
  );
  await expect(
    mac.locator('a[href="https://github.com/limjcp/EasyAI/releases/latest/download/KONX-Worker-macOS-x64.dmg.sha256"]'),
  ).toHaveCount(1);
  await expect(mac.getByRole('link', { name: 'SHA-256 checksum' })).toHaveCount(2);
  await expect(page.locator('a[href*=".dmg"]')).toHaveCount(4);

  const setup = page.getByRole('heading', { name: 'Finish setup in the app' });
  await expect(setup).toBeVisible();
  await expect(page.getByText(/Set up automatically/i).first()).toBeVisible();
  await expect(
    page.getByText(/downloads the pinned Ollama package/i),
  ).toBeVisible();
  await expect(page.getByText(/LFM3 on Windows and macOS/i).first()).toBeVisible();
});

test('download page warns EasyAI users to migrate before uninstalling', async ({ page }) => {
  await page.goto('/download');

  const upgrade = page.locator('#upgrade');
  await expect(
    upgrade.getByRole('heading', { name: 'Upgrading from EasyAI Worker' }),
  ).toBeVisible();
  await expect(upgrade).toContainText(
    /Install KONX while EasyAI Worker is still installed/i,
  );
  await expect(upgrade).toContainText(/do not delete %APPDATA%\\EasyAI manually/i);
  await expect(upgrade).toContainText(/Close EasyAI Worker/i);
  await expect(upgrade).toContainText(
    /KONX tab shows the same balance and worker/i,
  );
  await expect(upgrade).toContainText(/Only then uninstall EasyAI Worker/i);
  await expect(upgrade).toContainText(/macOS: install the KONX DMG/i);
  await expect(upgrade).toContainText(
    /old EasyAI uninstaller removes its local wallet data/i,
  );
});

test('a token request shows the token, expiry, and announces copied', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const consoleMessages: string[] = [];
  page.on('console', (message) => consoleMessages.push(message.text()));

  await mockEnrollment(page, 201, { token: TOKEN, expiresAt: EXPIRES_AT });

  await page.goto('/download#token');
  await page.getByRole('button', { name: 'Get enrollment token' }).click();

  const tokenField = page.getByLabel('Enrollment token', { exact: true });
  await expect(tokenField).toHaveValue(TOKEN);
  await expect(tokenField).toHaveAttribute('readonly', '');
  await expect(tokenField).toBeFocused();
  await expect(page.locator('time[data-enroll-expiry]')).toHaveAttribute(
    'datetime',
    EXPIRES_AT,
  );
  await expect(page.locator('#enroll-expiry')).toContainText(/expires/i);
  await expect(page.locator('[data-enroll-status]')).toContainText(/shown once/i);
  await expect(page.locator('[data-enroll-request]')).toBeHidden();

  const copy = page.locator('[data-enroll-copy]');
  await copy.click();

  // The reset is 2s; assert the copied state while it is still visible.
  await expect(copy).toHaveText('Copied', { timeout: 1500 });
  await expect(page.getByRole('button', { name: 'Copied enrollment token' })).toBeVisible();
  await expect(page.locator('[data-enroll-status]')).toHaveText('Copied');
  await expect(page.locator('#enroll-privacy')).toContainText('Shown once. Do not share it.');

  const storage = await page.evaluate(() =>
    JSON.stringify({
      local: Object.keys(localStorage).map((key) => [key, localStorage.getItem(key)]),
      session: Object.keys(sessionStorage).map((key) => [key, sessionStorage.getItem(key)]),
    }),
  );
  const clipboard = await page.evaluate(() => navigator.clipboard.readText());

  expect(clipboard).toBe(TOKEN);
  expect(storage).not.toContain(TOKEN);
  expect(page.url()).not.toContain(TOKEN);
  expect(consoleMessages.join('\n')).not.toContain(TOKEN);
});

for (const scenario of [
  {
    status: 429,
    code: 'RATE_LIMITED',
    message: /too many tokens requested from this ip address/i,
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

test('token requests are JSON to keep issuance non-simple cross-site', async ({
  page,
}) => {
  const captured: { contentType?: string; body?: string | null } = {};

  await page.route('**/v1/worker/enroll-token', async (route) => {
    const request = route.request();
    captured.contentType = request.headers()['content-type'] ?? '';
    captured.body = request.postData();
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({ token: TOKEN, expiresAt: EXPIRES_AT }),
    });
  });

  await page.goto('/download#token');
  await page.getByRole('button', { name: 'Get enrollment token' }).click();
  await expect(page.getByLabel('Enrollment token', { exact: true })).toHaveValue(TOKEN);

  expect(captured.contentType).toContain('application/json');
  expect(captured.body).toBe('{}');
});

test('a network failure keeps the panel usable and offers a retry', async ({ page }) => {
  await page.route('**/v1/worker/enroll-token', (route) => route.abort('failed'));

  await page.goto('/download#token');
  await page.getByRole('button', { name: 'Get enrollment token' }).click();

  const alert = page.getByRole('alert');
  await expect(alert).toContainText(/could not reach the server/i);
  await expect(alert).toBeFocused();
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
});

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
