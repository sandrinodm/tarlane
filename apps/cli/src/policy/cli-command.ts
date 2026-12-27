/**
 * Builds a command the operator can copy as is. `npx` doesn't install a persistent `tarlane`
 * executable, so the command names the package and pins the release that manages the stage.
 */
export function npxCommand(releaseVersion: string, args: string): string {
  return `npx @tarlane/cli@${releaseVersion} ${args}`;
}
