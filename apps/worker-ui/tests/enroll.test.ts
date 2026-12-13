import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The Enroll panel's in-app token generation: the markup copy, the manual
 * paste fallback, and the generate flow's ordering (the server is asked for
 * a token only after the URL, Setup state, and saved limits all pass). The
 * screen itself needs a DOM and the Tauri bridge, so — like the Chat markup
 * tests — these pin the shipped HTML and the screen/API source instead.
 */

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const enrollSource = readFileSync(
  new URL('../src/screens/enroll.ts', import.meta.url),
  'utf8',
);
const apiSource = readFileSync(new URL('../src/api.ts', import.meta.url), 'utf8');
const tauriSource = readFileSync(
  new URL('../src-tauri/src/lib.rs', import.meta.url),
  'utf8',
);
const coreLibSource = readFileSync(
  new URL('../src-tauri/core/src/lib.rs', import.meta.url),
  'utf8',
);

function panelSlice(id: string): string {
  const start = html.indexOf(`id="panel-${id}"`);
  const end = html.indexOf('</section>', start);
  return html.slice(start, end);
}

function normalized(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function elementText(source: string, id: string): string {
  const idIndex = source.indexOf(`id="${id}"`);
  if (idIndex < 0) {
    return '';
  }
  const open = source.indexOf('>', idIndex);
  const close = source.indexOf('</', open);
  return normalized(source.slice(open + 1, close));
}

function elementMarkup(source: string, id: string): string {
  const idIndex = source.indexOf(`id="${id}"`);
  if (idIndex < 0) {
    return '';
  }
  const start = source.lastIndexOf('<', idIndex);
  const close = source.indexOf('>', idIndex);
  return source.slice(start, close + 1);
}

describe('Enroll panel markup', () => {
  const panel = panelSlice('enroll');

  it('explains in-app generation without sending the user elsewhere for a token', () => {
    expect(normalized(panel)).toContain(
      'Enrollment links this computer to the KONX worker network. No website visit needed: finish Setup, then choose Generate token & enroll. The app requests a one-time token from the KONX server, enrolls this computer, and discards the token — it is never saved to disk. You can also paste a token from an operator.',
    );
    expect(panel.toLowerCase()).not.toContain('download page');
  });

  it('marks the pasted token as optional', () => {
    expect(panel).toContain(
      '<label for="enroll-token">Enrollment token (optional)</label>',
    );
  });

  it('offers a secondary Generate token & enroll button inside the form', () => {
    const formStart = panel.indexOf('id="enroll-form"');
    const form = panel.slice(formStart, panel.indexOf('</form>', formStart));
    const markup = elementMarkup(form, 'enroll-generate');

    expect(markup).toContain('id="enroll-generate"');
    expect(markup).toContain('type="button"');
    expect(markup).not.toContain('primary');
    expect(elementText(form, 'enroll-generate')).toBe('Generate token & enroll');
  });

  it('keeps the manual Enroll submit as the primary action', () => {
    const markup = elementMarkup(panel, 'enroll-submit');

    expect(markup).toContain('type="submit"');
    expect(markup).toContain('primary');
    expect(elementText(panel, 'enroll-submit')).toBe('Enroll this computer');
  });
});

describe('enroll screen copy', () => {
  it('tells an empty manual submit to paste a token or generate one here', () => {
    expect(enrollSource).toContain(
      'Paste a token, or choose Generate token & enroll to get one here.',
    );
    expect(enrollSource).not.toContain('download page');
    expect(enrollSource).not.toContain('KONX download page');
  });

  it('uses the shared retry copy for the Setup and Limits stops', () => {
    expect(enrollSource).toContain(
      'Finish the Setup tab first so Ollama and the LFM3 model are ready, then try again.',
    );
    expect(enrollSource).toContain(
      'Contribution is turned off in Limits. Turn it on there, then try again.',
    );
  });

  it('points both existing outcomes back at Generate token & enroll', () => {
    expect(enrollSource).toContain(
      'If it shows Error, open Diagnostics to see why, then choose Generate token & enroll again.',
    );
    expect(enrollSource).toContain(
      'The worker did not start, so the token was not used. Fix the message above, then choose Generate token & enroll again.',
    );
    expect(enrollSource).not.toContain('paste a fresh token');
  });
});

describe('generate-and-enroll flow', () => {
  const generateHandler = enrollSource.slice(
    enrollSource.indexOf("generate.addEventListener('click'"),
  );

  it('validates and saves the server address before preparing enrollment', () => {
    const validate = generateHandler.indexOf('isValidControlPlaneUrl(urlInput.value)');
    const save = generateHandler.indexOf('controller.setControlPlaneUrl(urlInput.value)');
    const prepare = generateHandler.indexOf('prepareEnrollment()');

    expect(validate).toBeGreaterThanOrEqual(0);
    expect(save).toBeGreaterThan(validate);
    expect(prepare).toBeGreaterThan(save);
  });

  it('mints a token only after Setup and the saved limits pass', () => {
    const prepare = generateHandler.indexOf('prepareEnrollment()');
    const mint = generateHandler.indexOf(
      'api.requestEnrollToken(',
    );
    const enroll = generateHandler.indexOf('enrollWithToken(generatedToken)');

    expect(mint).toBeGreaterThan(prepare);
    expect(enroll).toBeGreaterThan(mint);
    expect(generateHandler).toContain('controller.controlPlaneUrl');
  });

  it('checks Setup and opens the Setup tab before any minting', () => {
    const prepareStart = enrollSource.indexOf('const prepareEnrollment');
    const prepare = enrollSource.slice(
      prepareStart,
      enrollSource.indexOf('const enrollWithToken', prepareStart),
    );

    expect(prepare).toContain('api.checkWorkerSetup()');
    expect(prepare).toContain("element<HTMLButtonElement>(document, '#tab-setup').click()");
    expect(prepare).toContain('...DEFAULT_POLICY, enabled: true');
    expect(prepare).not.toContain('requestEnrollToken');
  });

  it('shares one enrollWithToken helper between the submit and generate paths', () => {
    expect(enrollSource).toContain('const enrollWithToken = async (token: string)');
    expect(enrollSource).toContain('const startEnrollment = async (');
    expect(enrollSource).toContain('await startEnrollment({ ENROLL_TOKEN: token }, false)');
    expect(enrollSource).toContain("startEnrollment({ RECOVERY_CODE: recoveryCode }, true)");
    expect(enrollSource).toContain('await enrollWithToken(token)');
    expect(enrollSource).toContain('await enrollWithToken(generatedToken)');
  });

  it('keeps a generated token out of the input, storage, and policy', () => {
    expect(enrollSource).not.toContain('tokenInput.value = generatedToken');
    expect(enrollSource).not.toContain('localStorage');
    // The generated token lives in one local variable, cleared in `finally`.
    expect(enrollSource).toContain("let generatedToken = '';");
    expect(generateHandler).toContain("generatedToken = '';");
    expect(generateHandler).toContain('restoreButtons();');
  });

  it('disables both buttons while busy and restores both labels afterwards', () => {
    expect(enrollSource).toContain('submit.disabled = true;');
    expect(enrollSource).toContain('generate.disabled = true;');
    expect(enrollSource).toContain(
      "submit.textContent = restoring ? 'Restoring…' : 'Enrolling…';",
    );
    expect(enrollSource).toContain("generate.textContent = 'Generating…';");
    expect(enrollSource).toContain(
      "submit.textContent = restoring ? 'Restore this wallet' : 'Enroll this computer';",
    );
    expect(enrollSource).toContain("generate.textContent = 'Generate token & enroll';");
  });
});

describe('native token request wiring', () => {
  it('invokes the requestEnrollToken command from the API layer', () => {
    expect(apiSource).toContain(
      "requestEnrollToken(controlPlaneUrl: string): Promise<string>",
    );
    expect(apiSource).toContain(
      "invoke<string>('requestEnrollToken', { controlPlaneUrl })",
    );
    expect(apiSource).toContain('held in memory only for the one enroll spawn');
    expect(apiSource).toContain('never persisted');
  });

  it('registers the async Tauri command and maps core errors by code', () => {
    expect(tauriSource).toContain('async fn requestEnrollToken(');
    expect(tauriSource).toContain('spawn_blocking');
    expect(tauriSource).toContain(
      'CoreError::new(error.code(), error.to_string())',
    );
    expect(tauriSource).toContain('requestEnrollToken,');
  });

  it('exports the core token request', () => {
    expect(coreLibSource).toContain('pub mod enroll_token;');
    expect(coreLibSource).toContain('request_enroll_token');
    expect(coreLibSource).toContain('EnrollTokenError');
  });
});
