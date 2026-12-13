import { test, expect, type Page } from '@playwright/test';

const operationalStatus = () => ({
  status: 'operational',
  generatedAt: new Date().toISOString(),
  staleAfterSeconds: 30,
  workers: { active: 1, total: 1 },
  models: [
    {
      key: 'lfm3',
      revision: '2026-11-01',
      status: 'active',
      activeWorkers: 1,
      p50TtftMs: 840,
    },
  ],
  jobs24h: 42,
  tokens24h: 1200,
  components: {
    gateway: 'operational',
    scheduler: 'operational',
    workerNetwork: 'operational',
  },
});

const NO_CAPACITY =
  'No contributor is online right now. Try again when the network has capacity.';

function chunk(content: string): string {
  return JSON.stringify({
    id: 'chatcmpl-test',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'lfm3',
    choices: [{ index: 0, delta: { content } }],
  });
}

function sse(events: string[]): string {
  return events.map((event) => `data: ${event}\n\n`).join('');
}

async function mockStatus(page: Page, payload: unknown, status = 200): Promise<void> {
  await page.route('**/v1/public/status', (route) =>
    route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify(payload),
    }),
  );
}

async function mockChat(
  page: Page,
  options: { status?: number; body: string; contentType?: string },
): Promise<{ bodies: Array<Record<string, unknown>> }> {
  const bodies: Array<Record<string, unknown>> = [];

  await page.route('**/v1/chat/completions', async (route) => {
    bodies.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.fulfill({
      status: options.status ?? 200,
      contentType: options.contentType ?? 'text/event-stream',
      body: options.body,
    });
  });

  return { bodies };
}

const assistantMessages = (page: Page) =>
  page.locator('[data-chat-message][data-role="assistant"]');

const userMessages = (page: Page) =>
  page.locator('[data-chat-message][data-role="user"]');

const sendButton = (page: Page) =>
  page.getByRole('button', { name: 'Send', exact: true });

const apiKey = (page: Page) => page.getByLabel('API key');

const messageBox = (page: Page) => page.getByLabel('Message');

async function startChat(page: Page, key = 'test-key'): Promise<void> {
  await page.goto('/chat');
  await apiKey(page).fill(key);
  await expect(messageBox(page)).toBeEnabled();
}

test('zero active workers disables the composer and never posts chat', async ({ page }) => {
  const empty = operationalStatus();
  empty.workers.active = 0;
  empty.models = [];
  await mockStatus(page, empty);

  let chatRequests = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/v1/chat/completions') chatRequests += 1;
  });

  await page.goto('/chat');
  await expect(page.getByText(NO_CAPACITY)).toBeVisible();

  await apiKey(page).fill('test-key');

  await expect(messageBox(page)).toBeDisabled();
  await expect(sendButton(page)).toBeDisabled();
  expect(chatRequests).toBe(0);
});

test('an operational lfm3 worker enables chat and renders streamed chunks', async ({
  page,
}) => {
  await mockStatus(page, operationalStatus());
  const { bodies } = await mockChat(page, {
    body: sse([chunk('Hello'), chunk(' from LFM3.'), '[DONE]']),
  });

  await startChat(page);
  await expect(page.getByText(/capacity available/i)).toBeVisible();

  await messageBox(page).fill('Hello there');
  await sendButton(page).click();

  const assistant = assistantMessages(page);
  await expect(assistant).toHaveCount(1);
  await expect(assistant).toContainText('Hello from LFM3.');
  await expect(assistant).toHaveAttribute('data-state', 'done');
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeHidden();

  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toMatchObject({
    model: 'lfm3/r1',
    stream: true,
    max_tokens: 512,
  });
  expect(bodies[0].messages).toEqual([{ role: 'user', content: 'Hello there' }]);
});

test('outgoing history is truncated oldest-first to the token budget and excludes partial assistant turns', async ({
  page,
}) => {
  await mockStatus(page, operationalStatus());

  // Per-message estimate is ceil(chars/4): each 1200-char block is 300 tokens.
  const sized = (marker: string, totalChars: number): string =>
    marker + 'x'.repeat(totalChars - marker.length);

  const oldestUser = sized('OLDEST_USER_MARKER ', 1200);
  const oldestAssistant = sized('OLDEST_ASSISTANT_MARKER ', 1200);
  const keptUser2 = sized('KEPT_USER_2_MARKER ', 1200);
  const keptAssistant2 = sized('KEPT_ASSISTANT_2_MARKER ', 1200);
  const keptUser3 = sized('KEPT_USER_3_MARKER ', 1200);
  const keptAssistant3 = sized('KEPT_ASSISTANT_3_MARKER ', 1200);
  const failedUser = 'FAILED_TURN_USER_MARKER';
  const failedPartial = 'FAILED_PARTIAL_ASSISTANT_MARKER should not resend';
  const stoppedUser = 'STOPPED_TURN_USER_MARKER';
  const stoppedPartial = 'STOPPED_PARTIAL_ASSISTANT_MARKER should not resend';
  const latestUser = 'LATEST_USER_TURN_MARKER';

  // The stopped turn is served by a fetch override (like the Stop test below)
  // that holds its stream open so Stop can abort it; every other network call
  // is queued through the page.route mock-SSE harness.
  const networkResponses = [
    sse([chunk(oldestAssistant), '[DONE]']),
    sse([chunk(keptAssistant2), '[DONE]']),
    sse([chunk(keptAssistant3), '[DONE]']),
    sse([
      chunk(failedPartial),
      JSON.stringify({
        error: { code: 'DEADLINE_EXCEEDED', message: 'job deadline exceeded' },
      }),
    ]),
    sse([chunk('Final answer.'), '[DONE]']),
  ];
  const bodies: Array<Record<string, unknown>> = [];
  let networkCall = 0;
  await page.route('**/v1/chat/completions', async (route) => {
    bodies.push(route.request().postDataJSON() as Record<string, unknown>);
    const body = networkResponses[networkCall] ?? sse([chunk('Final answer.'), '[DONE]']);
    networkCall += 1;
    await route.fulfill({ status: 200, contentType: 'text/event-stream', body });
  });

  await page.addInitScript(() => {
    const realFetch = window.fetch.bind(window);

    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;

      if (!url.includes('/v1/chat/completions')) return realFetch(input, init);

      let lastContent = '';
      try {
        const parsed: unknown = JSON.parse(
          typeof init?.body === 'string' ? init.body : '',
        );
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          'messages' in parsed &&
          Array.isArray(parsed.messages) &&
          parsed.messages.length > 0
        ) {
          const last: unknown = parsed.messages[parsed.messages.length - 1];
          if (
            typeof last === 'object' &&
            last !== null &&
            'content' in last &&
            typeof last.content === 'string'
          ) {
            lastContent = last.content;
          }
        }
      } catch {
        lastContent = '';
      }

      if (lastContent !== 'STOPPED_TURN_USER_MARKER') return realFetch(input, init);

      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let closed = false;
          const fail = (): void => {
            if (closed) return;
            closed = true;
            try {
              controller.error(new DOMException('Aborted', 'AbortError'));
            } catch {
              closed = true;
            }
          };
          init?.signal?.addEventListener('abort', fail);
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                choices: [
                  {
                    index: 0,
                    delta: {
                      content:
                        'STOPPED_PARTIAL_ASSISTANT_MARKER should not resend',
                    },
                  },
                ],
              })}\n\n`,
            ),
          );
        },
      });

      return Promise.resolve(
        new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
      );
    };
  });

  await startChat(page);

  const assistants = assistantMessages(page);

  const sendAndWaitForState = async (
    text: string,
    assistantIndex: number,
    state: string,
  ): Promise<void> => {
    await messageBox(page).fill(text);
    await sendButton(page).click();
    await expect(assistants.nth(assistantIndex)).toHaveAttribute(
      'data-state',
      state,
    );
  };

  await sendAndWaitForState(oldestUser, 0, 'done');
  await sendAndWaitForState(keptUser2, 1, 'done');
  await sendAndWaitForState(keptUser3, 2, 'done');
  await sendAndWaitForState(failedUser, 3, 'failed');

  // Stopped turn (index 4): partial text arrives, then Stop aborts before [DONE].
  await messageBox(page).fill(stoppedUser);
  await sendButton(page).click();
  await expect(assistants.nth(4)).toContainText(stoppedPartial);
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(assistants.nth(4)).toHaveAttribute('data-state', 'stopped');

  // Final send: the request body must be the newest suffix within budget.
  await sendAndWaitForState(latestUser, 5, 'done');

  // Displayed transcript is unchanged: partials are still visible.
  await expect(assistants.nth(3)).toContainText(failedPartial);
  await expect(assistants.nth(4)).toContainText(stoppedPartial);
  await expect(userMessages(page)).toHaveCount(6);

  // The stopped call bypassed the network mock, so it is absent from bodies.
  expect(bodies).toHaveLength(5);
  const finalMessages = bodies[4].messages as Array<{
    role: string;
    content: string;
  }>;
  expect(finalMessages).toEqual([
    { role: 'user', content: keptUser2 },
    { role: 'assistant', content: keptAssistant2 },
    { role: 'user', content: keptUser3 },
    { role: 'assistant', content: keptAssistant3 },
    { role: 'user', content: failedUser },
    { role: 'user', content: stoppedUser },
    { role: 'user', content: latestUser },
  ]);

  const estimatedTokens = finalMessages.reduce(
    (total, message) => total + Math.ceil(message.content.length / 4),
    0,
  );
  expect(estimatedTokens).toBeLessThanOrEqual(1500);

  const serialized = JSON.stringify(bodies[4].messages);
  expect(serialized).not.toContain('OLDEST_USER_MARKER');
  expect(serialized).not.toContain('OLDEST_ASSISTANT_MARKER');
  expect(serialized).not.toContain('FAILED_PARTIAL_ASSISTANT_MARKER');
  expect(serialized).not.toContain('STOPPED_PARTIAL_ASSISTANT_MARKER');
});

test('New chat restores the empty state and clears the transcript', async ({ page }) => {
  await mockStatus(page, operationalStatus());
  await mockChat(page, {
    body: sse([chunk('Hello'), chunk(' from LFM3.'), '[DONE]']),
  });

  await startChat(page);
  await messageBox(page).fill('Hello there');
  await sendButton(page).click();
  await expect(assistantMessages(page)).toContainText('Hello from LFM3.');

  await page.getByRole('button', { name: 'New chat', exact: true }).click();

  await expect(page.getByText('No messages yet')).toBeVisible();
  await expect(page.locator('[data-chat-message]')).toHaveCount(0);
  await expect(messageBox(page)).toHaveValue('');
  await expect(messageBox(page)).toBeEnabled();
});

test('503 NO_CAPACITY shows a request-specific message, not a stale capacity claim', async ({
  page,
}) => {
  await mockStatus(page, operationalStatus());
  await mockChat(page, {
    status: 503,
    contentType: 'application/json',
    body: JSON.stringify({
      error: { code: 'NO_CAPACITY', message: 'No eligible worker.' },
    }),
  });

  let statusRequests = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/v1/public/status') statusRequests += 1;
  });

  await startChat(page);
  await messageBox(page).fill('Hello?');
  await sendButton(page).click();

  await expect(
    page.getByText('No worker was available for this request.'),
  ).toBeVisible();
  await expect(page.getByText(NO_CAPACITY)).toHaveCount(0);
  await expect(assistantMessages(page)).toHaveCount(0);
  await expect(userMessages(page)).toContainText('Hello?');

  await expect.poll(() => statusRequests).toBeGreaterThan(1);
  await expect(page.getByText(/capacity available/i)).toBeVisible();
  await expect(page.getByText(NO_CAPACITY)).toHaveCount(0);
});

test('429 shows the rate-limit message from the server', async ({ page }) => {
  await mockStatus(page, operationalStatus());
  await mockChat(page, {
    status: 429,
    contentType: 'application/json',
    body: JSON.stringify({
      error: {
        code: 'RATE_LIMITED',
        message: 'Request window exhausted. Try again in 30 seconds.',
      },
    }),
  });

  await startChat(page);
  await messageBox(page).fill('Hello?');
  await sendButton(page).click();

  await expect(
    page.getByText('Request window exhausted. Try again in 30 seconds.'),
  ).toBeVisible();
  await expect(assistantMessages(page)).toHaveCount(0);
});

test('a stream that ends without [DONE] keeps partial text and reports interruption', async ({
  page,
}) => {
  await mockStatus(page, operationalStatus());
  await mockChat(page, { body: sse([chunk('Partial answer')]) });

  await startChat(page);
  await messageBox(page).fill('Start');
  await sendButton(page).click();

  const assistant = assistantMessages(page);
  await expect(assistant).toHaveAttribute('data-state', 'interrupted');
  await expect(assistant).toContainText('Partial answer');
  await expect(assistant).toContainText('Response interrupted.');
});

test('a mid-stream error event keeps partial text and marks the response failed', async ({
  page,
}) => {
  await mockStatus(page, operationalStatus());
  await mockChat(page, {
    body: sse([
      chunk('Partial answer'),
      JSON.stringify({
        error: { code: 'DEADLINE_EXCEEDED', message: 'job deadline exceeded' },
      }),
    ]),
  });

  await startChat(page);
  await messageBox(page).fill('Start');
  await sendButton(page).click();

  const assistant = assistantMessages(page);
  await expect(assistant).toHaveAttribute('data-state', 'failed');
  await expect(assistant).toContainText('Partial answer');
  await expect(page.getByText('job deadline exceeded')).toBeVisible();
});

test('401 reports an invalid key and keeps the key for correction', async ({ page }) => {
  await mockStatus(page, operationalStatus());
  await mockChat(page, {
    status: 401,
    contentType: 'application/json',
    body: JSON.stringify({ error: { code: 'UNAUTHORIZED' } }),
  });

  await startChat(page, 'bad-key');
  await messageBox(page).fill('Hello?');
  await sendButton(page).click();

  await expect(page.getByText('That API key was not accepted.')).toBeVisible();
  await expect(apiKey(page)).toHaveValue('bad-key');
  await expect(assistantMessages(page)).toHaveCount(0);
});

test('Enter sends while Shift+Enter inserts a line break', async ({ page }) => {
  await mockStatus(page, operationalStatus());
  const { bodies } = await mockChat(page, {
    body: sse([chunk('Got it.'), '[DONE]']),
  });

  await startChat(page);
  const box = messageBox(page);
  await box.fill('Line one');
  await box.press('Shift+Enter');
  await box.pressSequentially('Line two');

  expect(bodies).toHaveLength(0);

  await box.press('Enter');
  await expect(assistantMessages(page)).toContainText('Got it.');

  expect(bodies).toHaveLength(1);
  expect(bodies[0].messages).toEqual([
    { role: 'user', content: 'Line one\nLine two' },
  ]);
});

test('the API key persists in sessionStorage after reload, never localStorage', async ({
  page,
}) => {
  await mockStatus(page, operationalStatus());
  await page.goto('/chat');

  await apiKey(page).fill('session-key');
  await page.reload();

  await expect(apiKey(page)).toHaveValue('session-key');

  const stored = await page.evaluate(() => ({
    session: sessionStorage.getItem('easyai-chat-key'),
    local: localStorage.getItem('easyai-chat-key'),
    search: window.location.search,
  }));

  expect(stored.session).toBe('session-key');
  expect(stored.local).toBeNull();
  expect(stored.search).toBe('');
});

test('Stop aborts the stream and keeps the partial response', async ({ page }) => {
  await mockStatus(page, operationalStatus());

  await page.addInitScript(() => {
    const realFetch = window.fetch.bind(window);

    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;

      if (!url.includes('/v1/chat/completions')) return realFetch(input, init);

      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let closed = false;

          const fail = (): void => {
            if (closed) return;
            closed = true;
            controller.error(new DOMException('Aborted', 'AbortError'));
          };

          init?.signal?.addEventListener('abort', fail);

          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                choices: [{ index: 0, delta: { content: 'Partial answer' } }],
              })}\n\n`,
            ),
          );

          window.setTimeout(() => {
            if (closed) return;
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  choices: [
                    { index: 0, delta: { content: ' that should not arrive.' } },
                  ],
                })}\n\n`,
              ),
            );
            window.setTimeout(() => {
              if (closed) return;
              closed = true;
              controller.close();
            }, 5_000);
          }, 1_500);
        },
      });

      return Promise.resolve(
        new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
      );
    };
  });

  await startChat(page);
  await messageBox(page).fill('Start a long answer');
  await sendButton(page).click();

  const assistant = assistantMessages(page);
  const stop = page.getByRole('button', { name: 'Stop', exact: true });
  await expect(stop).toBeFocused();
  await expect(assistant).toContainText('Partial answer');

  await stop.click();

  await expect(assistant).toHaveAttribute('data-state', 'stopped');
  await expect(assistant).toContainText('Partial answer');
  await expect(assistant).not.toContainText('should not arrive');
  await expect(stop).toBeHidden();
  await expect(messageBox(page)).toBeEnabled();
  await expect(messageBox(page)).toBeFocused();
});

test('a missing key disables Send and explains what is needed', async ({ page }) => {
  await mockStatus(page, operationalStatus());
  await page.goto('/chat');

  await expect(page.getByText('Enter your API key to start.')).toBeVisible();
  await expect(sendButton(page)).toBeDisabled();

  await messageBox(page).fill('Hello without a key');
  await expect(sendButton(page)).toBeDisabled();
});

test('stale status data disables the composer and explains the delay', async ({
  page,
}) => {
  const stale = operationalStatus();
  stale.generatedAt = new Date(Date.now() - 120_000).toISOString();
  await mockStatus(page, stale);

  await page.goto('/chat');
  await expect(
    page.getByText('Network data is delayed. Capacity may be out of date.'),
  ).toBeVisible();
  await expect(messageBox(page)).toBeDisabled();
  await expect(sendButton(page)).toBeDisabled();
});

test('an unavailable status endpoint keeps the composer closed', async ({ page }) => {
  await mockStatus(page, {}, 503);

  await page.goto('/chat');
  await expect(
    page.getByText('Checking network capacity is unavailable right now.'),
  ).toBeVisible();
  await expect(messageBox(page)).toBeDisabled();
  await expect(sendButton(page)).toBeDisabled();
});
