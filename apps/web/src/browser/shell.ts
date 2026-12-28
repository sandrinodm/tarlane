/**
 * Browser effects shared by the server-rendered page and its interactive components. Keep the
 * dispatcher free of UI runtime imports so plain pages pay only for DOM bindings.
 */
type ShellCommand =
  | { readonly _tag: 'Navigate'; readonly href: string }
  | { readonly _tag: 'Notice'; readonly target: HTMLElement; readonly text: string }
  | { readonly _tag: 'OpenFinder'; readonly dialog: HTMLDialogElement }
  | { readonly _tag: 'FinderReady'; readonly dialog: HTMLDialogElement }
  | { readonly _tag: 'SelectedImage'; readonly image: string };

/**
 * Component and form adapters receive the same shell interface.
 */
export type Dispatch = (command: ShellCommand) => void;

/**
 * Browser navigation stays on the dashboard origin, including after an enhanced form submission.
 */
export function localDestination(href: string, origin: string): string | undefined {
  const url = URL.parse(href, origin);
  return url &&
    url.origin === origin &&
    !url.username &&
    !url.password &&
    (url.protocol === 'https:' || url.protocol === 'http:')
    ? url.href
    : undefined;
}

/**
 * The shell owns the native dialog, status targets and document navigation.
 */
export const dispatch: Dispatch = (command) => {
  switch (command._tag) {
    case 'Navigate': {
      const url = localDestination(command.href, location.origin);
      if (url) {
        location.assign(url);
      }

      return;
    }
    case 'Notice':
      command.target.textContent = command.text;
      return;
    case 'OpenFinder':
    case 'FinderReady': {
      const { dialog } = command;
      if (command._tag === 'OpenFinder' && !dialog.open) {
        dialog.showModal();
      }

      if (dialog.open) {
        const input = dialog.querySelector('input');
        input?.focus();
        input?.select();
      }

      return;
    }
    case 'SelectedImage':
      applyImage(command.image);
  }
};

/**
 * Only replace the example, preserving the rest of the server-authored command.
 */
function applyImage(image: string) {
  for (const block of document.querySelectorAll<HTMLElement>('[data-command]')) {
    block.textContent = block.dataset.command?.replaceAll('team/api:latest', image) ?? '';
  }
}
