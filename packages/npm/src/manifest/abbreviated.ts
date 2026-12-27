import { Predicate } from 'effect';

import type { JsonValue } from './summary.ts';

import { jsonValue } from './summary.ts';

/**
 * Inputs that decide `hasInstallScript` beyond the manifest scripts.
 */
export type AbbreviatedManifestOptions = {
  /**
   * Whether the tarball ships a `binding.gyp` at the package root, which makes npm run `node-gyp
   * rebuild` on install unless `gypfile` is false.
   */
  hasBindingGyp?: boolean;

  /**
   * The package.json inside the tarball. Npm runs its install scripts, so they count even when the
   * manifest of the publish document leaves them out.
   */
  packageJson?: { readonly gypfile?: unknown; readonly scripts?: unknown };

  /**
   * Whether a `hasInstallScript` value already on the manifest is trusted. True only for manifests
   * computed by another registry; publish documents are client input and must not be able to hide
   * install scripts.
   */
  trustDeclaredInstallScript?: boolean;
};

/**
 * JSON object record accepted by npm manifest and packument builders.
 */
export type JsonObject = { readonly [key: string]: JsonValue | undefined };

/**
 * Abbreviated npm version manifest returned by {@link buildAbbreviatedManifest}.
 */
export type AbbreviatedManifest = { [key: string]: JsonValue };

/**
 * Abbreviated npm packument returned by {@link abbreviatePackument}.
 */
export interface AbbreviatedPackument {
  /**
   * Package name copied from the source packument.
   */
  name: JsonValue;

  /**
   * Dist-tag mapping copied from the source packument.
   */
  'dist-tags': JsonValue;

  /**
   * Last-modified timestamp copied from `time.modified` when present.
   */
  modified?: JsonValue;

  /**
   * Per-version publish timestamp map preserved for release-age clients.
   */
  time?: JsonValue;

  /**
   * Map from version string to abbreviated version manifest.
   */
  versions: Record<string, JsonValue>;
}

/**
 * Fields retained from a full version manifest in npm's abbreviated install-v1 form.
 */
const ABBREVIATED_MANIFEST_FIELDS: ReadonlyArray<string> = [
  'name',
  'version',
  'deprecated',
  'dependencies',
  'optionalDependencies',
  'devDependencies',
  'peerDependencies',
  'peerDependenciesMeta',
  'acceptDependencies',
  'bin',
  'directories',
  'dist',
  'engines',
  'funding',
  'os',
  'cpu',
  'libc',
  '_hasShrinkwrap',
];

/**
 * Builds the abbreviated (install-v1) form of one version manifest.
 *
 * The field set follows npm's documented abbreviated version object, plus `libc`, which pnpm and
 * Yarn use to pick native binaries.
 */
export function buildAbbreviatedManifest(
  manifest: JsonObject,
  options: AbbreviatedManifestOptions = {},
): AbbreviatedManifest {
  const pairs: Array<[string, JsonValue]> = [];
  for (const field of ABBREVIATED_MANIFEST_FIELDS) {
    const value = manifest[field];
    if (value !== undefined) {
      pairs.push([field, jsonValue(value)]);
    }
  }

  const bundleDependencies = manifest.bundleDependencies ?? manifest.bundledDependencies;
  if (bundleDependencies !== undefined) {
    pairs.push(['bundleDependencies', jsonValue(bundleDependencies)]);
  }

  const hasInstallScript =
    (options.trustDeclaredInstallScript === true && manifest.hasInstallScript === true) ||
    declaresInstallScript(manifest.scripts) ||
    declaresInstallScript(options.packageJson?.scripts) ||
    (options.hasBindingGyp === true && (options.packageJson ?? manifest).gypfile !== false);
  if (hasInstallScript) {
    pairs.push(['hasInstallScript', true]);
  }

  return Object.fromEntries(pairs);
}

/**
 * Reports whether package scripts run during install, which npm surfaces as `hasInstallScript` so
 * clients can honour `--ignore-scripts` policies.
 */
function declaresInstallScript(scripts: unknown): boolean {
  return (
    Predicate.isObject(scripts) &&
    ('preinstall' in scripts || 'install' in scripts || 'postinstall' in scripts)
  );
}

/**
 * Converts a full packument into the abbreviated install-v1 document.
 *
 * `time` is kept because pnpm and other release-age aware clients read it.
 */
export function abbreviatePackument(packument: JsonObject): AbbreviatedPackument {
  const rawVersions = packument.versions;
  const versionsEntries = Predicate.isObject(rawVersions) ? Object.entries(rawVersions) : [];
  const versions = Object.fromEntries(
    versionsEntries.map(([version, manifest]): [string, JsonValue] => [
      version,
      Predicate.isObject(manifest)
        ? buildAbbreviatedManifest(manifest, { trustDeclaredInstallScript: true })
        : jsonValue(manifest),
    ]),
  );
  const result: AbbreviatedPackument = {
    name: jsonValue(packument.name),
    'dist-tags': jsonValue(packument['dist-tags']),
    versions,
  };
  const time = packument.time;
  if (Predicate.isObject(time)) {
    if (time.modified !== undefined) {
      result.modified = jsonValue(time.modified);
    }

    result.time = jsonValue(time);
  }

  return result;
}
