import { bindForm } from './forms.ts';
import { finder } from './navigation.ts';
import { dispatch } from './shell.ts';
import { table } from './table.ts';

for (const form of document.querySelectorAll<HTMLFormElement>('form.edit')) {
  bindForm(form, dispatch);
}

for (const root of document.querySelectorAll<HTMLElement>('.grid')) {
  table(root);
}

/**
 * Global navigation is only present on authenticated screens.
 */
const dialog = document.querySelector<HTMLDialogElement>('#finder');
if (dialog) {
  finder(dialog, dispatch);
}

for (const button of document.querySelectorAll<HTMLButtonElement>('[data-copy]')) {
  button.addEventListener('click', () => {
    void copy(button);
  });
}

/**
 * Select text for manual copying when clipboard access is unavailable.
 */
async function copy(button: HTMLButtonElement) {
  const code = button.parentElement?.querySelector('code');
  if (!code) {
    return;
  }

  try {
    await navigator.clipboard.writeText(code.textContent);
    dispatch({ _tag: 'Notice', target: button, text: 'Copied' });
  } catch {
    const range = document.createRange();
    range.selectNodeContents(code);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    dispatch({ _tag: 'Notice', target: button, text: 'Select & copy' });
  }

  window.setTimeout(() => {
    dispatch({ _tag: 'Notice', target: button, text: 'Copy' });
  }, 2300);
}

window.addEventListener('pageshow', (event) => {
  if (event.persisted) {
    location.replace(location.href);
  }
});

/**
 * Mount the interactive example only on the Docker setup page.
 */
const editor = document.querySelector<HTMLElement>('#image-editor');
if (editor) {
  const controller = new AbortController();
  try {
    const { mountImageReference } = await import('./image-reference.ts');
    mountImageReference(editor, 'team/api:latest', dispatch, controller.signal);
  } catch {
    editor.textContent = 'Replace team/api:latest with your image and tag.';
  }

  window.addEventListener('pagehide', () => controller.abort(), { once: true });
}

/**
 * Load the kit only on pages with choices. Unenhanced forms retain their radio groups.
 */
const groups = document.querySelectorAll<HTMLFieldSetElement>('fieldset[data-picker]');
if (groups.length && 'showPopover' in HTMLElement.prototype) {
  const controller = new AbortController();
  window.addEventListener('pagehide', () => controller.abort(), { once: true });
  const controls = await import('./select.ts').catch(() => undefined);
  if (controls) {
    for (const [index, group] of groups.entries()) {
      controls.mountSelect(group, 'choice-' + index, controller.signal);
    }
  }
}
