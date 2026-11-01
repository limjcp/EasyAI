import { errorMessage } from '../api';
import type { Controller } from '../controller';
import { diagnosticsFileName } from '../diagnostics';
import { element } from '../dom';

export function mountDiagnostics(controller: Controller): void {
  const build = element<HTMLButtonElement>(document, '#diagnostics-build');
  const copy = element<HTMLButtonElement>(document, '#diagnostics-copy');
  const preview = element<HTMLTextAreaElement>(document, '#diagnostics-preview');
  const statusLine = element<HTMLParagraphElement>(
    document,
    '#diagnostics-status',
  );

  build.addEventListener('click', () => {
    build.disabled = true;
    build.textContent = 'Collecting…';
    statusLine.textContent = 'Collecting the latest log lines…';
    void (async () => {
      try {
        const bundle = await controller.buildDiagnostics();
        const text = JSON.stringify(bundle, null, 2);
        preview.value = text;
        downloadText(diagnosticsFileName(), text);
        statusLine.textContent =
          'Diagnostics file created. Review the preview before sharing it.';
        controller.notify('success', 'Diagnostics file created.');
      } catch (error) {
        statusLine.textContent = `Could not create diagnostics: ${errorMessage(error)}`;
        controller.notify('error', 'Could not create the diagnostics file.');
      } finally {
        build.disabled = false;
        build.textContent = 'Create diagnostics file';
      }
    })();
  });

  copy.addEventListener('click', () => {
    if (preview.value.length === 0) {
      statusLine.textContent = 'Create a diagnostics file first.';
      return;
    }
    void (async () => {
      try {
        await navigator.clipboard.writeText(preview.value);
        statusLine.textContent = 'Copied to the clipboard.';
      } catch {
        preview.select();
        statusLine.textContent =
          'Copying is blocked here. The text is selected — press Ctrl+C.';
      }
    })();
  });
}

function downloadText(fileName: string, text: string): void {
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 0);
}
