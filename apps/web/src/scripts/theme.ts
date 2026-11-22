type Theme = 'light' | 'dark';

const STORAGE_KEY = 'easyai-theme';
const LEGACY_STORAGE_KEY = 'theme';
const root = document.documentElement;
const THEME_COLORS: Record<Theme, string> = {
  dark: '#05080C',
  light: '#F4F8FA',
};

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
  document
    .querySelector('meta[data-theme-color]')
    ?.setAttribute('content', THEME_COLORS[theme]);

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
  // Dark is the brand default; only an explicit saved choice changes it.
  applyTheme(readStoredTheme() ?? 'dark', false);

  for (const toggle of document.querySelectorAll<HTMLElement>('[data-theme-toggle]')) {
    toggle.addEventListener('click', toggleTheme);
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', setup, { once: true });
} else {
  setup();
}
