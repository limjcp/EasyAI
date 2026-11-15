import { test, expect, type Page } from '@playwright/test';

interface WaitlistPayload {
  email: string;
  audience: string;
  consent: boolean;
  source: string;
  website: string;
  note?: string;
}

async function mockWaitlist(page: Page, capture: (payload: WaitlistPayload) => void): Promise<void> {
  await page.route('**/v1/waitlist', async (route) => {
    capture(route.request().postDataJSON() as WaitlistPayload);
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });
}

for (const placement of [
  { name: 'contribute', path: '/contribute#invite', source: '/contribute' },
  { name: 'home', path: '/#access', source: '/' },
]) {
  test(`API-only waitlist on ${placement.name} sends audience api and offers no contributor invite`, async ({
    page,
  }) => {
    const payloads: WaitlistPayload[] = [];
    await mockWaitlist(page, (body) => {
      payloads.push(body);
    });

    await page.goto(placement.path);

    const form = page.locator('[data-waitlist-form]');
    await expect(form.getByRole('heading', { name: 'Request API access' })).toBeVisible();
    await expect(form.getByText(/request an invite/i)).toHaveCount(0);
    await expect(form.getByText(/contributing a pc/i)).toHaveCount(0);
    await expect(form.locator('select[name="audience"]')).toHaveCount(0);
    await expect(form.getByRole('button', { name: 'Request API access' })).toBeVisible();

    await form.getByLabel('Email', { exact: true }).fill('person@example.com');
    await form.getByLabel(/email me about api access/i).check();
    await form.getByRole('button', { name: 'Request API access' }).click();

    const success = page.locator('[data-waitlist-success]');
    await expect(success).toBeVisible();
    await expect(success).toContainText('API access request received.');
    await expect(success).toContainText('We’ll email you if a slot opens.');
    await expect(page.locator('[data-waitlist-success-title]')).toBeFocused();

    expect(payloads).toHaveLength(1);
    const payload = payloads[0]!;
    expect(payload).toMatchObject({
      email: 'person@example.com',
      audience: 'api',
      consent: true,
      source: placement.source,
    });
    expect(payload.website).toBe('');
    expect(payload.note).toBeUndefined();
  });
}
