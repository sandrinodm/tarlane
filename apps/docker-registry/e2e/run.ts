import { execFile } from 'node:child_process';

/**
 * Most output kept per command: 64 MiB.
 */
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/**
 * Settings for {@link run}.
 */
type RunOptions = {
  /**
   * Text written to the command's standard input.
   */
  stdin?: string;

  /**
   * Variables added to the current environment.
   */
  env?: Record<string, string>;
};

/**
 * Runs a command and returns what it printed. Fails with that output when it exits with an error.
 */
export function run(
  command: string,
  args: Array<string>,
  options: RunOptions = {},
): Promise<string> {
  return new Promise((done, reject) => {
    const child = execFile(
      command,
      args,
      { env: { ...process.env, ...options.env }, maxBuffer: MAX_OUTPUT_BYTES },
      (cause, stdout, stderr) => {
        const output = stdout + stderr;
        if (cause === null) {
          done(output);
          return;
        }

        reject(new Error(`${command} ${args.join(' ')} failed:\n${output}`, { cause }));
      },
    );
    child.stdin?.end(options.stdin ?? '');
  });
}
