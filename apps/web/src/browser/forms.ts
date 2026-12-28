import type { Dispatch } from './shell.ts';

import { localDestination } from './shell.ts';

/**
 * Server validation errors stay beside the form and leave its draft intact.
 */
async function submit(form: HTMLFormElement, send: Dispatch) {
  const submitter = form.querySelector<HTMLButtonElement>('button[type="submit"]');
  const result = form.querySelector('output');
  if (!submitter || !result || submitter.disabled) {
    return;
  }

  const body = new URLSearchParams();
  for (const [name, value] of new FormData(form)) {
    if (typeof value === 'string') {
      body.append(name, value);
    }
  }

  submitter.disabled = true;
  /**
   * Publish validation errors in the output next to this form.
   */
  const notify = (text: string) => send({ _tag: 'Notice', target: result, text });
  notify('');
  try {
    const response = await fetch(location.href, {
      method: 'POST',
      body,
      headers: { 'X-Dashboard-Form': '1' },
      mode: 'same-origin',
      redirect: 'error',
    });
    const next = response.headers.get('X-Dashboard-Location');
    if (next && response.ok && localDestination(next, location.origin)) {
      send({ _tag: 'Navigate', href: next });
      return;
    }

    const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
    notify(
      doc.querySelector('[role=alert]')?.textContent ??
        'Unable to save. Reload to check the latest state.',
    );
  } catch {
    notify('Could not confirm the change. Reload before trying again.');
  }

  submitter.disabled = false;
}

/**
 * Bind one form and keep credential responses in the browser's normal document navigation.
 */
export function bindForm(form: HTMLFormElement, send: Dispatch) {
  const action = form.dataset.action;
  if (action === 'createDockerCredential') {
    const pull = form.querySelector<HTMLInputElement>('input[value="pull"]');
    if (pull) {
      /**
       * Show the pull access that the registry includes with write actions.
       */
      const syncPull = () => {
        const required =
          form.querySelector('input[value="push"]:checked, input[value="delete"]:checked') !== null;
        if (required) {
          pull.checked = true;
        }

        pull.disabled = required;
      };
      form.addEventListener('change', syncPull);
      syncPull();
    }
  }

  const standalone = [
    'createToken',
    'createUserToken',
    'createDockerCredential',
    'cleanupPublishAttempts',
  ].includes(action ?? '');
  form.addEventListener('submit', (event) => {
    if (standalone) {
      const button = form.querySelector<HTMLButtonElement>('button[type="submit"]');
      if (button) {
        button.disabled = true;
      }
    } else {
      event.preventDefault();
      void submit(form, send);
    }
  });
}
