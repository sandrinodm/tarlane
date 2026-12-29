import * as Cloudflare from '@alchemy.run/cloudflare';
import { compatibility } from '@tarlane/workers/defaults';
import * as Alchemy from 'alchemy';
import { AlchemyContext } from 'alchemy/AlchemyContext';
import * as Output from 'alchemy/Output';
import * as Secrets from 'alchemy/Secrets';
import { ConfigProvider, Effect } from 'effect';

import type { DeploySettings } from './config/settings.ts';
import type { TarlaneMigrationEntry } from './stack-metadata.ts';

import { DEFAULT_DOMAIN_STAGE, settingsForStage } from './config/settings.ts';
import { optionalSetting, settingFailure } from './config/values.ts';
import { seedAdminUser } from './resources/admin-user.ts';
import { npmDownloadsDatasetName } from './resources/downloads.ts';
import { buildPackagedOutput } from './stack-metadata.ts';
import { dockerBindings, npmAudience, npmBindings, webBindings } from './workers/bindings.ts';
import { domainProps } from './workers/domains.ts';
import { checkedBindings } from './workers/grants.ts';

export {
  effectiveSettingsSnapshot,
  enabledLoginProviders,
  requiredSecretNames,
} from './stack-metadata.ts';
export type { LoginProviderId } from './stack-metadata.ts';

/**
 * Stack name shared by source and packaged Tarlane deployments.
 */
export const TARLANE_STACK_NAME = 'Tarlane';

/**
 * Worker that holds the deployment state of every Tarlane stage in an account. It is separate from
 * Alchemy's default `alchemy-state-store`, because each Alchemy release only accepts its own store
 * version and other projects in the account may use another release.
 */
export const TARLANE_STATE_STORE = 'tarlane-state-store';

/**
 * Current schema version of the operator deployment record persisted in stack outputs.
 */
export const TARLANE_DEPLOYMENT_RECORD_SCHEMA_VERSION = 1 as const;

/**
 * Logical resource and action identifiers owned by the Tarlane stack.
 */
export const TARLANE_LOGICAL_IDS = {
  /**
   * Shared D1 database storing registry metadata and migrations.
   */
  database: 'Registry',

  /**
   * Shared R2 bucket storing npm tarballs and OCI blobs.
   */
  bucket: 'Artifacts',

  /**
   * Generated secret hashing OIDC replay nonces.
   */
  oidcReplayHashSecret: 'OidcReplayHashSecret',

  /**
   * Analytics Engine dataset recording npm package downloads.
   */
  downloads: 'NpmDownloads',

  /**
   * Generated dashboard session signing secret.
   */
  sessionSecret: 'SessionSecret',

  /**
   * Npm registry Worker.
   */
  npmRegistry: 'NpmRegistry',

  /**
   * Docker / OCI registry Worker.
   */
  dockerRegistry: 'DockerRegistry',

  /**
   * Dashboard Worker and static assets.
   */
  web: 'Web',

  /**
   * First-admin seeding action.
   */
  seedAdminUser: 'SeedAdminUser',
} as const;

/**
 * Source artifact paths used by local development (`apps/cli/alchemy.dev.ts`).
 */
interface TarlaneSourceTarget {
  /**
   * Selects source-tree bundling and Vite compilation.
   */
  readonly mode: 'source';

  /**
   * Directory containing SQL migrations.
   */
  readonly migrationsDir?: string | undefined;

  /**
   * Entry module for the npm registry Worker.
   */
  readonly npmMain?: string | undefined;

  /**
   * Entry module for the Docker registry Worker.
   */
  readonly dockerMain?: string | undefined;

  /**
   * Root directory of the dashboard Vite app.
   */
  readonly webRootDir?: string | undefined;
}

/**
 * Prebuilt packaged artifact paths resolved from an installed `@tarlane/cli` release.
 */
export interface TarlanePackagedTarget {
  /**
   * Selects prebuilt runtime-ready Worker modules (`bundle: false`) and prebuilt dashboard assets.
   */
  readonly mode: 'packaged';

  /**
   * Semantic version of the packaged `@tarlane/cli` release.
   */
  readonly releaseVersion: string;

  /**
   * Release manifest schema version validated when loading this release.
   */
  readonly manifestSchemaVersion: number;

  /**
   * Absolute path to the packaged SQL migrations directory.
   */
  readonly migrationsDir: string;

  /**
   * Absolute path to the prebuilt npm registry Worker entry module.
   */
  readonly npmMain: string;

  /**
   * Absolute path to the prebuilt Docker registry Worker entry module.
   */
  readonly dockerMain: string;

  /**
   * Absolute path to the prebuilt dashboard Worker server entry module.
   */
  readonly webMain: string;

  /**
   * Absolute path to the prebuilt dashboard client static assets directory.
   */
  readonly webAssetsDir: string;

  /**
   * Ordered migration inventory verified from the packaged release manifest.
   */
  readonly migrations: ReadonlyArray<TarlaneMigrationEntry>;
}

/**
 * Source or packaged artifact layout consumed by the shared Tarlane stack factory.
 */
type TarlaneStackTarget = TarlaneSourceTarget | TarlanePackagedTarget;

/**
 * Workers Logs settings shared by every Tarlane Worker.
 */
const observability = {
  /**
   * Enables Workers Logs ingestion for every deployed Worker.
   */
  enabled: true,

  /**
   * Fraction of requests sampled into Workers Logs.
   */
  head_sampling_rate: 0.1,
};

/**
 * Default source-tree artifact target, relative to the repository root where `pnpm dev` runs.
 */
const DEFAULT_SOURCE_TARGET: TarlaneSourceTarget = {
  /**
   * Selects source-tree bundling.
   */
  mode: 'source',

  /**
   * Default repository D1 SQL migrations directory.
   */
  migrationsDir: 'packages/db/src/migrations',

  /**
   * Default npm registry Worker entry file.
   */
  npmMain: 'apps/npm-registry/src/index.ts',

  /**
   * Default Docker registry Worker entry file.
   */
  dockerMain: 'apps/docker-registry/src/index.ts',

  /**
   * Default dashboard Vite project root directory.
   */
  webRootDir: 'apps/web',
};

/**
 * Options for constructing the shared Tarlane Alchemy stack.
 */
export interface CreateTarlaneStackOptions {
  /**
   * Source or packaged artifact layout.
   */
  readonly target?: TarlaneStackTarget | undefined;

  /**
   * Optional provider layer override (for isolated cloud auth or offline tests).
   */
  readonly providers?: ReturnType<typeof Cloudflare.providers> | undefined;

  /**
   * Optional state layer override (for isolated cloud state or offline tests).
   */
  readonly state?:
    | ReturnType<typeof Cloudflare.state>
    | ReturnType<typeof Alchemy.inMemoryState>
    | undefined;

  /**
   * Isolated deployment-only environment map for packaged CLI runs. When provided, the stack
   * declares Alchemy `secrets` with `Secrets.ProcessEnv({ disabled: true })` so neither ambient
   * `process.env` nor any caller cwd `.env` file can leak into Worker settings.
   */
  readonly isolatedEnv?: Readonly<Record<string, string>> | undefined;
}

/**
 * Resolves concrete filesystem entrypoints for a source or packaged stack target.
 */
function resolveTargetPaths(target: TarlaneStackTarget) {
  if (target.mode === 'packaged') {
    return {
      isPackaged: true,
      migrationsDir: target.migrationsDir,
      npmMain: target.npmMain,
      dockerMain: target.dockerMain,
    };
  }

  return {
    isPackaged: false,
    migrationsDir: target.migrationsDir ?? 'packages/db/src/migrations',
    npmMain: target.npmMain ?? 'apps/npm-registry/src/index.ts',
    dockerMain: target.dockerMain ?? 'apps/docker-registry/src/index.ts',
  };
}

/**
 * Declares the npm and Docker registry Workers in source or packaged (`bundle: false`) mode.
 */
const declareRegistryWorkers = Effect.fnUntraced(function* (params: {
  readonly isPackaged: boolean;
  readonly npmMain: string;
  readonly dockerMain: string;
  readonly settings: DeploySettings;
  readonly database: Cloudflare.D1.Database;
  readonly bucket: Cloudflare.R2.Bucket;
  readonly downloads: Cloudflare.AnalyticsEngine.Dataset;
  readonly oidcReplayHashSecret: Alchemy.Random;
}) {
  const npmEnv = checkedBindings('npm', {
    DB: params.database,
    BUCKET: params.bucket,
    NPM_REGISTRY_PUBLIC_URL: Cloudflare.Worker.URL,
    OIDC_REPLAY_HASH_SECRET: params.oidcReplayHashSecret.text,
    DOWNLOADS: params.downloads,
    ...npmBindings(params.settings, params.downloads.dataset),
  });
  const dockerEnv = checkedBindings('docker', {
    DB: params.database,
    BUCKET: params.bucket,
    DOCKER_REGISTRY_PUBLIC_URL: Cloudflare.Worker.URL,
    ...dockerBindings(params.settings),
  });
  const npmBase = {
    main: params.npmMain,
    compatibility,
    observability,
    crons: ['23 * * * *'],
    ...domainProps(params.settings.npmDomain),
    env: npmEnv,
  };
  const dockerBase = {
    main: params.dockerMain,
    compatibility,
    observability,
    crons: ['37 * * * *'],
    ...domainProps(params.settings.dockerDomain),
    env: dockerEnv,
  };
  const npmRegistry = params.isPackaged
    ? yield* Cloudflare.Worker(TARLANE_LOGICAL_IDS.npmRegistry, { ...npmBase, bundle: false })
    : yield* Cloudflare.Worker(TARLANE_LOGICAL_IDS.npmRegistry, npmBase);
  const dockerRegistry = params.isPackaged
    ? yield* Cloudflare.Worker(TARLANE_LOGICAL_IDS.dockerRegistry, { ...dockerBase, bundle: false })
    : yield* Cloudflare.Worker(TARLANE_LOGICAL_IDS.dockerRegistry, dockerBase);

  return { npmRegistry, dockerRegistry };
});

/**
 * Declares the dashboard Worker (`Web`) for source Vite compilation or packaged prebuilt assets.
 */
const declareWebWorker = Effect.fnUntraced(function* (params: {
  readonly target: TarlaneStackTarget;
  readonly settings: DeploySettings;
  readonly database: Cloudflare.D1.Database;
  readonly bucket: Cloudflare.R2.Bucket;
  readonly downloads: Cloudflare.AnalyticsEngine.Dataset;
  readonly sessionSecret: Alchemy.Random;
  readonly npmUrl: Output.Output<string | undefined>;
  readonly dockerUrl: Output.Output<string | undefined>;
}) {
  const oidcAudience =
    params.settings.npmDomain === undefined
      ? params.npmUrl.as<string>().pipe(Output.map((url) => npmAudience(new URL(url).hostname)))
      : npmAudience(params.settings.npmDomain);
  const webEnv = checkedBindings('web', {
    DB: params.database,
    BUCKET: params.bucket,
    APP_PUBLIC_URL: Cloudflare.Worker.URL,
    NPM_REGISTRY_PUBLIC_URL: params.npmUrl.as<string>(),
    DOCKER_REGISTRY_PUBLIC_URL: params.dockerUrl.as<string>(),
    OIDC_AUDIENCE: oidcAudience,
    SESSION_SECRET: params.sessionSecret.text,
    ...webBindings(params.settings, params.downloads.dataset),
  });

  if (params.target.mode === 'packaged') {
    return yield* Cloudflare.Worker(TARLANE_LOGICAL_IDS.web, {
      main: params.target.webMain,
      bundle: false,
      assets: { directory: params.target.webAssetsDir },
      compatibility,
      observability,
      ...domainProps(params.settings.webDomain),
      env: webEnv,
    });
  }

  return yield* Cloudflare.Website.Vite(TARLANE_LOGICAL_IDS.web, {
    rootDir: params.target.webRootDir ?? 'apps/web',
    compatibility,
    observability,
    ...domainProps(params.settings.webDomain),
    env: webEnv,
  });
});

/**
 * Refuses to deploy the source tree to Cloudflare. A source deployment would replace the record
 * that the operator CLI saves with each stage, and `alchemy deploy` could target a CLI-managed
 * stage.
 */
const requireLocalDevelopment = Effect.gen(function* () {
  const context = yield* AlchemyContext;
  if (!context.dev) {
    return yield* settingFailure(
      'The source tree only runs locally with `pnpm dev`. To deploy it to Cloudflare, run ' +
        '`pnpm build` and then `node apps/cli/dist/package/bin/tarlane.mjs deploy`. ' +
        'Nothing was changed.',
    );
  }

  return undefined;
});

/**
 * Builds the Tarlane Alchemy stack for local development from source or for packaged `@tarlane/cli`
 * releases.
 */
export function createTarlaneStack(options: CreateTarlaneStackOptions = {}) {
  const target: TarlaneStackTarget = options.target ?? DEFAULT_SOURCE_TARGET;
  const providers = options.providers ?? Cloudflare.providers();
  const state = options.state ?? Cloudflare.state({ workerName: TARLANE_STATE_STORE });
  const resolved = resolveTargetPaths(target);
  const stackProps =
    options.isolatedEnv !== undefined
      ? {
          providers,
          state,
          secrets: [
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: options.isolatedEnv })),
            Secrets.ProcessEnv({ disabled: true }),
          ],
        }
      : { providers, state };
  return Alchemy.Stack(
    TARLANE_STACK_NAME,
    stackProps,
    Effect.gen(function* () {
      const stage = yield* Alchemy.Stage;
      if (target.mode === 'source') {
        yield* requireLocalDevelopment;
      }

      const settings = yield* settingsForStage(stage);
      const configuredDomainStage = yield* optionalSetting('TARLANE_DOMAIN_STAGE');
      const hasCustomDomain =
        settings.webDomain !== undefined ||
        settings.npmDomain !== undefined ||
        settings.dockerDomain !== undefined;
      const effectiveDomainStage = hasCustomDomain
        ? (configuredDomainStage ?? DEFAULT_DOMAIN_STAGE)
        : undefined;

      const database = yield* Cloudflare.D1.Database(TARLANE_LOGICAL_IDS.database, {
        migrations: resolved.migrationsDir,
      });
      const bucket = yield* Cloudflare.R2.Bucket(TARLANE_LOGICAL_IDS.bucket);
      const oidcReplayHashSecret = yield* Alchemy.Random(TARLANE_LOGICAL_IDS.oidcReplayHashSecret);
      const downloads = yield* Cloudflare.AnalyticsEngine.Dataset(TARLANE_LOGICAL_IDS.downloads, {
        dataset: npmDownloadsDatasetName(stage),
      });
      const sessionSecret = yield* Alchemy.Random(TARLANE_LOGICAL_IDS.sessionSecret);

      const { npmRegistry, dockerRegistry } = yield* declareRegistryWorkers({
        isPackaged: resolved.isPackaged,
        npmMain: resolved.npmMain,
        dockerMain: resolved.dockerMain,
        settings,
        database,
        bucket,
        downloads,
        oidcReplayHashSecret,
      });
      const web = yield* declareWebWorker({
        target,
        settings,
        database,
        bucket,
        downloads,
        sessionSecret,
        npmUrl: npmRegistry.url,
        dockerUrl: dockerRegistry.url,
      });

      if (settings.adminEmail !== undefined) {
        yield* seedAdminUser(database, settings.adminEmail);
      }

      if (target.mode === 'source') {
        return { web: web.url, npmRegistry: npmRegistry.url, dockerRegistry: dockerRegistry.url };
      }

      return buildPackagedOutput({
        schemaVersion: TARLANE_DEPLOYMENT_RECORD_SCHEMA_VERSION,
        stackName: TARLANE_STACK_NAME,
        stage,
        releaseVersion: target.releaseVersion,
        manifestSchemaVersion: target.manifestSchemaVersion,
        migrations: target.migrations,
        settings,
        effectiveDomainStage,
        hasCustomDomain,
        database,
        bucket,
        downloads,
        npmRegistry,
        dockerRegistry,
        web,
      });
    }),
  );
}
