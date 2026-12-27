import type { PackageName } from '@tarlane/npm';

import { parsePackageName } from '@tarlane/npm';
import { Effect } from 'effect';

import type { PackageVisibility } from '../packages/visibility.ts';
import type { AuthToken } from './tokens.ts';

import { getPackageVisibility } from '../packages/visibility.ts';
import { RegistryConfig } from '../runtime/config.ts';
import { RegistryError } from '../runtime/errors.ts';
import { authenticateIncomingRequest, canReadPackage } from './tokens.ts';

/**
 * Package read authorization outcome for routes that serve package content.
 */
type PackageReadAuthorization = {
  /**
   * Authenticated token for private package reads, or null for public reads.
   */
  token: AuthToken | null;

  /**
   * Parsed package name from the route.
   */
  packageName: PackageName;

  /**
   * Stored package visibility, or null when the package is not local.
   */
  visibility: 'public' | 'private' | null;
};

/**
 * Authorizes package metadata and tarball reads. When a content query reports its package
 * visibility, authorize that observation directly. Without an observation, look up visibility by
 * package name.
 */
export const authorizePackageRead = Effect.fnUntraced(function* (
  name: string | PackageName,
  selectedVisibility?: PackageVisibility,
) {
  const packageName = typeof name === 'string' ? parsePackageName(name) : name;
  if (packageName === null) {
    return yield* RegistryError.notFound('package not found');
  }

  const visibility =
    selectedVisibility ?? (yield* getPackageVisibility(packageName.normalizedName));
  if (visibility === null || visibility === 'public') {
    return { token: null, packageName, visibility } satisfies PackageReadAuthorization;
  }

  const token = yield* authenticateIncomingRequest;
  const readable =
    token !== null && (yield* canReadPackage(token, packageName.name, packageName.scope));
  if (!readable) {
    // In hide mode a private package the caller cannot read is
    // indistinguishable from a missing one, as on npmjs.
    const { privateNotFoundMode } = yield* RegistryConfig;
    if (privateNotFoundMode === 'hide') {
      return yield* RegistryError.notFound('not found');
    }

    return yield* token === null
      ? RegistryError.unauthorized()
      : RegistryError.forbidden('token cannot read package');
  }

  return { token, packageName, visibility } satisfies PackageReadAuthorization;
});
