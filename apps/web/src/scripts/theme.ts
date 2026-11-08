type Theme = 'light' | 'dark';

const STORAGE_KEY = 'easyai-theme';
const LEGACY_STORAGE_KEY = 'theme';
const root = document.documentElement;
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');

function readStoredTheme(): Theme | null {
  try {
    const value =
      localStorage.getItem(STORAGE_KEY) ?? localStorage.getItem(LEGACY_STORAGE_KEY);
    return value === 'light' || value === 'dark' ? value : null;
  } catch {
    return null;
  }
}

function currentTheme(): Theme {
  return root.dataset.theme === 'dark' ? 'dark' : 'light';
}

function syncToggles(): void {
  const current = currentTheme();
  const next = current === 'dark' ? 'light' : 'dark';
  const label = `Switch to ${next} theme`;

  for (const toggle of document.querySelectorAll<HTMLElement>('[data-theme-toggle]')) {
    toggle.setAttribute('aria-label', label);
    toggle.setAttribute('title', label);
    toggle.setAttribute('data-current-theme', current);
  }
}

function applyTheme(theme: Theme, persist: boolean): void {
  root.dataset.theme = theme;
  root.style.colorScheme = theme;

  if (persist) {
    try {
      localStorage.setItem(STORAGE_KEY, theme);
    } catch {
      /* The choice still applies to this page when storage is unavailable. */
    }
  }

  syncToggles();
  window.dispatchEvent(
    new CustomEvent('easyai:themechange', { detail: { theme } })
  );
}

function toggleTheme(): void {
  applyTheme(currentTheme() === 'dark' ? 'light' : 'dark', true);
}

function setup(): void {
  applyTheme(readStoredTheme() ?? (darkQuery.matches ? 'dark' : 'light'), false);

  for (const toggle of document.querySelectorAll<HTMLElement>('[data-theme-toggle]')) {
    toggle.addEventListener('click', toggleTheme);
  }

  darkQuery.addEventListener('change', (event) => {
    if (readStoredTheme() === null) {
      applyTheme(event.matches ? 'dark' : 'light', false);
    }
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', setup, { once: true });
} else {
  setup();
}
