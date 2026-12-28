import type { Dispatch } from './shell.ts';

/**
 * Keyboard-first navigation, using the browser's modal focus management.
 */
export function finder(dialog: HTMLDialogElement, send: Dispatch) {
  const controller = new AbortController();
  window.addEventListener('pagehide', () => controller.abort(), { once: true });
  let loading = false;
  /**
   * Start only on user intent. A failed chunk leaves the real links usable and allows retry.
   */
  function open() {
    if (dialog.open) {
      return;
    }

    send({ _tag: 'OpenFinder', dialog });
    if (loading) {
      return;
    }

    loading = true;
    void import('./finder.ts')
      .then(({ mountFinder }) => mountFinder(dialog, controller.signal, send))
      .catch(() => {
        loading = false;
      });
  }
  document.querySelector('[data-jump]')?.addEventListener('click', open);
  document.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      open();
    }
  });
  dialog.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      // A focused search input otherwise consumes Escape by clearing the query.
      event.preventDefault();
      dialog.close();
      return;
    }

    const input = dialog.querySelector('input');
    const matches = Array.from(dialog.querySelectorAll('a'));
    const selected =
      document.activeElement instanceof HTMLAnchorElement
        ? matches.indexOf(document.activeElement)
        : -1;
    if (event.key === 'Enter' && event.target === input) {
      const first = matches[0];
      if (first) {
        send({ _tag: 'Navigate', href: first.href });
      }
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const index = selected + (event.key === 'ArrowDown' ? 1 : -1);
      if (index < 0) {
        input?.focus();
      } else {
        matches[index]?.focus();
      }
    }
  });
}
