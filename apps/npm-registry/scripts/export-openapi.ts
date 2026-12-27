import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { createRegistryOpenApiDocument, defaultOpenApiServerUrl } from '../src/openapi/export.ts';

/**
 * Returns the value that follows a command-line flag, or undefined when the flag is absent.
 */
function readFlag(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index === -1) {
    return undefined;
  }

  return process.argv[index + 1];
}

/**
 * Path given with `--out`, or undefined when the flag is missing. A missing path ends the script
 * with a usage message before anything is written.
 */
const out = readFlag('--out');

/**
 * Public base URL written into the document's `servers` list: the `--server-url` value when it is
 * given, otherwise the default for the registry.
 */
const serverUrl = readFlag('--server-url') ?? defaultOpenApiServerUrl;

if (!out) {
  console.error('Usage: pnpm openapi:export --out <path> [--server-url <url>]');
  process.exit(1);
}

/**
 * Absolute location of the output file, resolved from the working directory. Its parent directories
 * are created before the file is written.
 */
const outputPath = resolve(process.cwd(), out);

/**
 * The OpenAPI document for this registry, built for the chosen server URL.
 */
const document = createRegistryOpenApiDocument(serverUrl);

await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');

process.stdout.write(`Wrote registry OpenAPI document to ${outputPath}\n`);
