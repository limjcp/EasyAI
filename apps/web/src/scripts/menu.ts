const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function isVisible(element: HTMLElement): boolean {
  return element.getClientRects().length > 0;
}

function focusableWithin(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
  ).filter(isVisible);
}

function setupMenu(root: HTMLElement): void {
  const triggerNode = root.querySelector<HTMLButtonElement>('[data-menu-open]');
  const sheetNode = root.querySelector<HTMLElement>('[data-menu-sheet]');

  if (!triggerNode || !sheetNode) {
    return;
  }

  const trigger: HTMLButtonElement = triggerNode;
  const sheet: HTMLElement = sheetNode;
  const closeButton = sheet.querySelector<HTMLElement>('[data-menu-close]');
  const desktopQuery = window.matchMedia('(min-width: 1024px)');
  let lastFocused: HTMLElement | null = null;
  let isOpen = false;

  const isSheetOpen = (): boolean => isOpen;

  function onKeydown(event: KeyboardEvent): void {
    if (!isSheetOpen()) {
      return;
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      close(true);
      return;
    }

    if (event.key !== 'Tab') {
      return;
    }

    const items = focusableWithin(sheet);
    if (items.length === 0) {
      event.preventDefault();
      return;
    }

    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;

    if (event.shiftKey) {
      if (active === first || !sheet.contains(active)) {
        event.preventDefault();
        last.focus();
      }
      return;
    }

    if (active === last || !sheet.contains(active)) {
      event.preventDefault();
      first.focus();
    }
  }

  function open(): void {
    if (isOpen) {
      return;
    }

    lastFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    isOpen = true;
    sheet.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    document.documentElement.classList.add('menu-open');
    document.addEventListener('keydown', onKeydown);

    const target = closeButton ?? focusableWithin(sheet)[0] ?? sheet;
    target.focus();
  }

  function close(restoreFocus: boolean): void {
    if (!isOpen) {
      return;
    }

    isOpen = false;
    sheet.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    document.documentElement.classList.remove('menu-open');
    document.removeEventListener('keydown', onKeydown);

    if (restoreFocus) {
      (lastFocused ?? trigger).focus();
    }
  }

  trigger.addEventListener('click', () => {
    if (isSheetOpen()) {
      close(true);
    } else {
      open();
    }
  });

  closeButton?.addEventListener('click', () => close(true));

  for (const link of sheet.querySelectorAll<HTMLElement>('[data-menu-close-on-click]')) {
    link.addEventListener('click', () => close(false));
  }

  desktopQuery.addEventListener('change', (event) => {
    if (event.matches) {
      close(false);
    }
  });

  trigger.setAttribute('aria-expanded', 'false');
  sheet.hidden = true;
}

for (const root of document.querySelectorAll<HTMLElement>('[data-menu-root]')) {
  setupMenu(root);
}
