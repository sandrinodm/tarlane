import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, URL } from 'node:url';
import { describe, expect, it } from 'vite-plus/test';

/**
 * Migration that turns trusted publishers into workloads and grants.
 */
const workloadsMigration = '20261028100000_workloads.sql';

/**
 * Audience shared by most fixtures.
 */
const AUDIENCE = 'npm:registry.example.com';

/**
 * Expiry shared by every OIDC session token fixture.
 */
const SESSION_EXPIRES_AT = 1_900_000_000;

/**
 * GitHub claims shared by two packages (one workload, two grants).
 */
const SHARED_CLAIMS =
  '{"repository":"acme/widget","workflow_ref":{"file":"release.yml"},"environment":"production"}';

/**
 * Names the migration must produce for the trusted publisher fixtures below. Code that builds
 * default names for new workloads must return the same strings for the same input.
 */
const DEFAULT_NAME_FIXTURES = {
  /**
   * GitHub identity with a workflow file and an environment.
   */
  githubWorkflowEnvironment: 'GitHub acme/widget · release.yml · production',

  /**
   * GitLab identity in a subgroup with a CI config file.
   */
  gitlabWorkflow: 'GitLab group/sub/project · .gitlab-ci.yml',

  /**
   * CircleCI identity labelled with its VCS origin repository.
   */
  circleciRepository: 'CircleCI acme/widget',

  /**
   * GitHub identity without owner or repository labels.
   */
  githubNoLabels: 'GitHub 9001',

  /**
   * GitHub identity without selectors.
   */
  githubBare: 'GitHub acme/bare',

  /**
   * GitHub identity with a repository label but no owner label.
   */
  githubNameOnly: 'GitHub widget',
} as const;

/**
 * Applies every migration older than the workloads migration to a fresh database.
 */
function databaseBeforeWorkloadsMigration(): DatabaseSync {
  const directory = new URL('../migrations/', import.meta.url);
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(fileURLToPath(directory)).toSorted((left, right) =>
    left.localeCompare(right),
  )) {
    if (file.endsWith('.sql') && file < workloadsMigration) {
      db.exec(readFileSync(new URL(file, directory), 'utf8'));
    }
  }

  return db;
}

/**
 * Applies the workloads migration.
 */
function applyWorkloadsMigration(db: DatabaseSync) {
  db.exec(readFileSync(new URL(`../migrations/${workloadsMigration}`, import.meta.url), 'utf8'));
}

/**
 * Trusted publisher fixture row; omitted columns use the defaults below.
 */
type TrustedPublisherFixture = {
  /**
   * Trusted publisher id.
   */
  id: string;

  /**
   * Package the trusted publisher may publish.
   */
  package_name: string;

  /**
   * Provider id.
   */
  provider?: string;

  /**
   * Npm claims JSON.
   */
  claims_json: string;

  /**
   * Npm permissions JSON.
   */
  permissions_json?: string;

  /**
   * Owner label.
   */
  repository_owner?: string | null;

  /**
   * Repository label.
   */
  repository_name?: string | null;

  /**
   * Immutable repository id.
   */
  repository_id?: string | null;

  /**
   * Immutable owner id.
   */
  repository_owner_id?: string | null;

  /**
   * Workflow file selector.
   */
  workflow_filename?: string | null;

  /**
   * Environment selector.
   */
  environment?: string | null;

  /**
   * Expected audience.
   */
  audience?: string;

  /**
   * Enabled flag.
   */
  enabled?: number;

  /**
   * Creating token id.
   */
  created_by_token_id?: string | null;

  /**
   * Creation timestamp.
   */
  created_at?: number;

  /**
   * Update timestamp.
   */
  updated_at?: number;
};

/**
 * Inserts trusted publisher fixtures into the pre-migration table.
 */
function insertTrustedPublishers(db: DatabaseSync, rows: Array<TrustedPublisherFixture>) {
  const statement = db.prepare(`
    INSERT INTO npm_trusted_publishers (
      id, package_name, provider, claims_json, permissions_json, repository_owner, repository_name, repository_id,
      repository_owner_id, workflow_filename, environment, audience, enabled, created_by_token_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of rows) {
    statement.run(
      row.id,
      row.package_name,
      row.provider ?? 'github',
      row.claims_json,
      row.permissions_json ?? '["createPackage","createStagedPackage"]',
      row.repository_owner === undefined ? 'acme' : row.repository_owner,
      row.repository_name === undefined ? 'widget' : row.repository_name,
      row.repository_id === undefined ? '200' : row.repository_id,
      row.repository_owner_id === undefined ? '100' : row.repository_owner_id,
      row.workflow_filename ?? null,
      row.environment ?? null,
      row.audience ?? AUDIENCE,
      row.enabled ?? 1,
      row.created_by_token_id ?? null,
      row.created_at ?? 1000,
      row.updated_at ?? 1000,
    );
  }
}

/**
 * Inserts an OIDC session (and its token) for one trusted publisher.
 */
function insertSession(db: DatabaseSync, tokenId: string, trustedPublisherId: string) {
  db.prepare(
    `INSERT INTO npm_tokens (id, name, token_prefix, token_hash, token_mask, kind, can_publish, expires_at)
     VALUES (?, ?, ?, ?, ?, 'oidc_session', 1, ?)`,
  ).run(
    tokenId,
    tokenId,
    `prefix-${tokenId}`,
    `hash-${tokenId}`,
    `mask-${tokenId}`,
    SESSION_EXPIRES_AT,
  );
  db.prepare(
    `INSERT INTO npm_oidc_sessions (token_id, trusted_publisher_id, provider_subject_hash, repository, ref, sha, run_id,
       run_attempt, workflow_ref, environment, expires_at, created_at)
     VALUES (?, ?, ?, 'acme/widget', 'refs/heads/main', 'abc123', '42', '1', 'acme/widget/.github/workflows/release.yml@refs/heads/main', 'production', ?, 500)`,
  ).run(tokenId, trustedPublisherId, `subject-${tokenId}`, SESSION_EXPIRES_AT);
}

/**
 * Lists the names of a table's explicit indexes.
 */
function indexNames(db: DatabaseSync, table: string) {
  return db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name",
    )
    .all(table)
    .map((row) => row.name);
}

/**
 * Returns whether a schema object exists.
 */
function schemaObjectExists(db: DatabaseSync, name: string) {
  return (
    db.prepare('SELECT count(*) AS count FROM sqlite_master WHERE name = ?').get(name)?.count === 1
  );
}

/**
 * Seeds the pre-migration database with every trusted publisher edge case.
 */
function seedLegacyData(db: DatabaseSync) {
  db.exec(`
    INSERT INTO users (id, email) VALUES ('user-1', 'one@example.com');
    INSERT INTO npm_tokens (id, name, token_prefix, token_hash, token_mask, owner_user_id, kind)
    VALUES ('tok-admin', 'admin', 'p-admin', 'h-admin', 'm-admin', 'user-1', 'admin');
    INSERT INTO npm_packages (name, normalized_name)
    VALUES ('pkg-a', 'pkg-a'), ('pkg-b', 'pkg-b'), ('pkg-c', 'pkg-c'), ('pkg-d', 'pkg-d'),
           ('pkg-e', 'pkg-e'), ('pkg-f', 'pkg-f'), ('pkg-g', 'pkg-g'), ('pkg-h', 'pkg-h');
    INSERT INTO npm_oidc_replay_nonces (provider, issuer, subject_hash, jti_hash, expires_at, created_at)
    VALUES ('github', 'https://token.actions.githubusercontent.com', 'subject', 'jti', 2000, 1000);
  `);

  insertTrustedPublishers(db, [
    // Same identity on two packages: one workload, two grants.
    {
      id: 'tp_AAAAAAAAAAAAAAAAAAAAA',
      package_name: 'pkg-a',
      claims_json: SHARED_CLAIMS,
      workflow_filename: 'release.yml',
      environment: 'production',
      created_by_token_id: 'tok-admin',
      created_at: 1000,
      updated_at: 1100,
    },
    {
      id: 'tp_BBBBBBBBBBBBBBBBBBBBB',
      package_name: 'pkg-b',
      claims_json: SHARED_CLAIMS,
      workflow_filename: 'release.yml',
      environment: 'production',
      created_at: 900,
      updated_at: 1500,
    },
    // Same identity, disabled, with a smaller id and older timestamp: ignored.
    {
      id: 'tp_000000000000000000000',
      package_name: 'pkg-c',
      claims_json: SHARED_CLAIMS,
      workflow_filename: 'release.yml',
      environment: 'production',
      enabled: 0,
      created_at: 1,
      updated_at: 9999,
    },
    // Same identity under an older audience: a separate workload.
    {
      id: 'tp_CCCCCCCCCCCCCCCCCCCCC',
      package_name: 'pkg-d',
      claims_json: SHARED_CLAIMS,
      workflow_filename: 'release.yml',
      environment: 'production',
      audience: 'npm:old.example.com',
    },
    // Stage only.
    {
      id: 'tp_DDDDDDDDDDDDDDDDDDDDD',
      package_name: 'pkg-c',
      provider: 'gitlab',
      claims_json:
        '{"project_path":"group/sub/project","ci_config_ref_uri":{"file":".gitlab-ci.yml"}}',
      permissions_json: '["createStagedPackage"]',
      repository_owner: 'group/sub',
      repository_name: 'project',
      repository_owner_id: '300',
      repository_id: '400',
      workflow_filename: '.gitlab-ci.yml',
    },
    // Dist-tags only.
    {
      id: 'tp_EEEEEEEEEEEEEEEEEEEEE',
      package_name: 'pkg-d',
      provider: 'circleci',
      claims_json: '{"oidc.circleci.com/vcs-origin":"github.com/acme/widget"}',
      permissions_json: '["manageDistTags"]',
      repository_owner_id: 'org-uuid',
      repository_id: 'project-uuid',
    },
    // Invalid permission lists only ever allowed reading.
    {
      id: 'tp_FFFFFFFFFFFFFFFFFFFFF',
      package_name: 'pkg-e',
      claims_json: '{"repository":"acme/unknown"}',
      permissions_json: '["createPackage","bogus"]',
      repository_id: '201',
    },
    {
      id: 'tp_GGGGGGGGGGGGGGGGGGGGG',
      package_name: 'pkg-f',
      claims_json: '{"repository":"acme/empty"}',
      permissions_json: '[]',
      repository_id: '202',
    },
    {
      id: 'tp_HHHHHHHHHHHHHHHHHHHHH',
      package_name: 'pkg-g',
      claims_json: '{"repository":"acme/numeric"}',
      permissions_json: '[1]',
      repository_id: '203',
    },
    // Disabled: not migrated.
    {
      id: 'tp_IIIIIIIIIIIIIIIIIIIII',
      package_name: 'pkg-a',
      claims_json: '{"repository":"acme/disabled"}',
      repository_id: '204',
      enabled: 0,
    },
    // No immutable repository id: not migrated.
    {
      id: 'tp_JJJJJJJJJJJJJJJJJJJJJ',
      package_name: 'pkg-b',
      claims_json: '{"repository":"acme/no-ids"}',
      repository_id: null,
    },
    // No immutable owner id: not migrated.
    {
      id: 'tp_KKKKKKKKKKKKKKKKKKKKK',
      package_name: 'pkg-b',
      claims_json: '{"repository":"acme/no-owner-id"}',
      repository_id: '205',
      repository_owner_id: null,
    },
    // Legacy UUID id with every permission (duplicated) and no labels.
    {
      id: '123e4567-e89b-12d3-a456-426614174000',
      package_name: 'pkg-h',
      claims_json: '{"repository":"acme/uuid"}',
      permissions_json: '["manageDistTags","createPackage","createStagedPackage","createPackage"]',
      repository_owner: null,
      repository_name: null,
      repository_id: '9001',
    },
    // Long repository name: truncated to 100 characters.
    {
      id: 'tp_LLLLLLLLLLLLLLLLLLLLL',
      package_name: 'pkg-h',
      claims_json: '{"repository":"acme/long"}',
      repository_name: 'r'.repeat(120),
      repository_id: '206',
    },
    // Repository label without an owner label: the name falls back to the label.
    {
      id: 'tp_NNNNNNNNNNNNNNNNNNNNN',
      package_name: 'pkg-e',
      claims_json: '{"repository":"acme/name-only"}',
      repository_owner: null,
      repository_id: '208',
    },
    // Bare repository identity without selectors.
    {
      id: 'tp_MMMMMMMMMMMMMMMMMMMMM',
      package_name: 'pkg-e',
      claims_json: '{"repository":"acme/bare"}',
      repository_name: 'bare',
      repository_id: '207',
    },
  ]);

  insertSession(db, 'session-a', 'tp_AAAAAAAAAAAAAAAAAAAAA');
  insertSession(db, 'session-b', 'tp_BBBBBBBBBBBBBBBBBBBBB');
  insertSession(db, 'session-stage', 'tp_DDDDDDDDDDDDDDDDDDDDD');
  insertSession(db, 'session-circleci', 'tp_EEEEEEEEEEEEEEEEEEEEE');
  insertSession(db, 'session-uuid', '123e4567-e89b-12d3-a456-426614174000');
  insertSession(db, 'session-disabled', 'tp_IIIIIIIIIIIIIIIIIIIII');
  insertSession(db, 'session-no-ids', 'tp_JJJJJJJJJJJJJJJJJJJJJ');
}

/**
 * Builds a fresh database with legacy data and the workloads migration applied.
 */
function migratedDatabase() {
  const db = databaseBeforeWorkloadsMigration();
  seedLegacyData(db);
  const trustedPublishers = db.prepare('SELECT * FROM npm_trusted_publishers ORDER BY id').all();
  const sessions = db.prepare('SELECT * FROM npm_oidc_sessions ORDER BY token_id').all();
  applyWorkloadsMigration(db);

  return { db, trustedPublishers, sessions };
}

/**
 * Builds the expected grant row with migration defaults.
 */
function expectedGrantRow(
  id: string,
  workloadId: string,
  packageName: string,
  permission: 'read' | 'publish',
  [allowPublish, allowStage, allowDistTag]: [number, number, number],
  overrides: {
    granted_by_token_id?: string | null;
    created_at?: number;
    updated_at?: number;
  } = {},
) {
  return {
    id,
    workload_id: workloadId,
    package_name: packageName,
    organization_id: null,
    permission,
    allow_publish: allowPublish,
    allow_stage: allowStage,
    allow_dist_tag: allowDistTag,
    granted_by_user_id: null,
    granted_by_token_id: null,
    created_at: 1000,
    updated_at: 1000,
    ...overrides,
  };
}

describe('workloads migration', () => {
  it('creates one workload per distinct enabled trusted publisher identity', () => {
    const { db } = migratedDatabase();
    try {
      const rows = db
        .prepare(
          `SELECT id, name, provider, claims_json, subject_owner_id, subject_id, subject_owner_label, subject_label,
             audience, origin, enabled, read_token_ttl_seconds, description, created_by_user_id, created_by_token_id,
             last_exchanged_at, created_at, updated_at
           FROM workloads ORDER BY id`,
        )
        .all();
      const base = {
        provider: 'github',
        subject_owner_id: '100',
        subject_owner_label: 'acme',
        subject_label: 'widget',
        audience: AUDIENCE,
        origin: 'migration',
        enabled: 1,
        read_token_ttl_seconds: 1800,
        description: null,
        created_by_user_id: null,
        created_by_token_id: null,
        last_exchanged_at: null,
        created_at: 1000,
        updated_at: 1000,
      };
      expect(rows).toEqual([
        {
          ...base,
          id: 'wl_AAAAAAAAAAAAAAAAAAAAA',
          name: DEFAULT_NAME_FIXTURES.githubWorkflowEnvironment,
          claims_json: SHARED_CLAIMS,
          subject_id: '200',
          created_at: 900,
          updated_at: 1500,
        },
        {
          ...base,
          id: 'wl_CCCCCCCCCCCCCCCCCCCCC',
          name: DEFAULT_NAME_FIXTURES.githubWorkflowEnvironment,
          claims_json: SHARED_CLAIMS,
          subject_id: '200',
          audience: 'npm:old.example.com',
        },
        {
          ...base,
          id: 'wl_DDDDDDDDDDDDDDDDDDDDD',
          name: DEFAULT_NAME_FIXTURES.gitlabWorkflow,
          provider: 'gitlab',
          claims_json:
            '{"project_path":"group/sub/project","ci_config_ref_uri":{"file":".gitlab-ci.yml"}}',
          subject_owner_id: '300',
          subject_id: '400',
          subject_owner_label: 'group/sub',
          subject_label: 'project',
        },
        {
          ...base,
          id: 'wl_EEEEEEEEEEEEEEEEEEEEE',
          name: DEFAULT_NAME_FIXTURES.circleciRepository,
          provider: 'circleci',
          claims_json: '{"oidc.circleci.com/vcs-origin":"github.com/acme/widget"}',
          subject_owner_id: 'org-uuid',
          subject_id: 'project-uuid',
        },
        {
          ...base,
          id: 'wl_FFFFFFFFFFFFFFFFFFFFF',
          name: 'GitHub acme/widget',
          claims_json: '{"repository":"acme/unknown"}',
          subject_id: '201',
        },
        {
          ...base,
          id: 'wl_GGGGGGGGGGGGGGGGGGGGG',
          name: 'GitHub acme/widget',
          claims_json: '{"repository":"acme/empty"}',
          subject_id: '202',
        },
        {
          ...base,
          id: 'wl_HHHHHHHHHHHHHHHHHHHHH',
          name: 'GitHub acme/widget',
          claims_json: '{"repository":"acme/numeric"}',
          subject_id: '203',
        },
        {
          ...base,
          id: 'wl_LLLLLLLLLLLLLLLLLLLLL',
          name: `GitHub acme/${'r'.repeat(120)}`.slice(0, 100),
          claims_json: '{"repository":"acme/long"}',
          subject_id: '206',
          subject_label: 'r'.repeat(120),
        },
        {
          ...base,
          id: 'wl_MMMMMMMMMMMMMMMMMMMMM',
          name: DEFAULT_NAME_FIXTURES.githubBare,
          claims_json: '{"repository":"acme/bare"}',
          subject_id: '207',
          subject_label: 'bare',
        },
        {
          ...base,
          id: 'wl_NNNNNNNNNNNNNNNNNNNNN',
          name: DEFAULT_NAME_FIXTURES.githubNameOnly,
          claims_json: '{"repository":"acme/name-only"}',
          subject_id: '208',
          subject_owner_label: null,
        },
        {
          ...base,
          id: 'wl_b12d3a456426614174000',
          name: DEFAULT_NAME_FIXTURES.githubNoLabels,
          claims_json: '{"repository":"acme/uuid"}',
          subject_id: '9001',
          subject_owner_label: null,
          subject_label: null,
        },
      ]);
      expect(rows.every((row) => String(row.name).length <= 100)).toBe(true);
    } finally {
      db.close();
    }
  });

  it('creates one grant per migrated trusted publisher, keeping its id and mapping permissions', () => {
    const { db } = migratedDatabase();
    try {
      const rows = db
        .prepare(
          `SELECT id, workload_id, package_name, organization_id, permission, allow_publish, allow_stage, allow_dist_tag,
             granted_by_user_id, granted_by_token_id, created_at, updated_at
           FROM npm_workload_grants ORDER BY id`,
        )
        .all();
      expect(rows).toEqual([
        expectedGrantRow(
          '123e4567-e89b-12d3-a456-426614174000',
          'wl_b12d3a456426614174000',
          'pkg-h',
          'publish',
          [1, 1, 1],
        ),
        expectedGrantRow(
          'tp_AAAAAAAAAAAAAAAAAAAAA',
          'wl_AAAAAAAAAAAAAAAAAAAAA',
          'pkg-a',
          'publish',
          [1, 1, 0],
          {
            granted_by_token_id: 'tok-admin',
            updated_at: 1100,
          },
        ),
        expectedGrantRow(
          'tp_BBBBBBBBBBBBBBBBBBBBB',
          'wl_AAAAAAAAAAAAAAAAAAAAA',
          'pkg-b',
          'publish',
          [1, 1, 0],
          {
            created_at: 900,
            updated_at: 1500,
          },
        ),
        expectedGrantRow(
          'tp_CCCCCCCCCCCCCCCCCCCCC',
          'wl_CCCCCCCCCCCCCCCCCCCCC',
          'pkg-d',
          'publish',
          [1, 1, 0],
        ),
        expectedGrantRow(
          'tp_DDDDDDDDDDDDDDDDDDDDD',
          'wl_DDDDDDDDDDDDDDDDDDDDD',
          'pkg-c',
          'publish',
          [0, 1, 0],
        ),
        expectedGrantRow(
          'tp_EEEEEEEEEEEEEEEEEEEEE',
          'wl_EEEEEEEEEEEEEEEEEEEEE',
          'pkg-d',
          'publish',
          [0, 0, 1],
        ),
        expectedGrantRow(
          'tp_FFFFFFFFFFFFFFFFFFFFF',
          'wl_FFFFFFFFFFFFFFFFFFFFF',
          'pkg-e',
          'read',
          [0, 0, 0],
        ),
        expectedGrantRow(
          'tp_GGGGGGGGGGGGGGGGGGGGG',
          'wl_GGGGGGGGGGGGGGGGGGGGG',
          'pkg-f',
          'read',
          [0, 0, 0],
        ),
        expectedGrantRow(
          'tp_HHHHHHHHHHHHHHHHHHHHH',
          'wl_HHHHHHHHHHHHHHHHHHHHH',
          'pkg-g',
          'read',
          [0, 0, 0],
        ),
        expectedGrantRow(
          'tp_LLLLLLLLLLLLLLLLLLLLL',
          'wl_LLLLLLLLLLLLLLLLLLLLL',
          'pkg-h',
          'publish',
          [1, 1, 0],
        ),
        expectedGrantRow(
          'tp_MMMMMMMMMMMMMMMMMMMMM',
          'wl_MMMMMMMMMMMMMMMMMMMMM',
          'pkg-e',
          'publish',
          [1, 1, 0],
        ),
        expectedGrantRow(
          'tp_NNNNNNNNNNNNNNNNNNNNN',
          'wl_NNNNNNNNNNNNNNNNNNNNN',
          'pkg-e',
          'publish',
          [1, 1, 0],
        ),
      ]);
    } finally {
      db.close();
    }
  });

  it('keeps every OIDC session, fills the provider, and links migrated ones to their workload', () => {
    const { db, sessions } = migratedDatabase();
    try {
      const providers = new Map([
        ['session-circleci', 'circleci'],
        ['session-stage', 'gitlab'],
      ]);
      const expectedSessions = [];
      for (const { trusted_publisher_id: _trustedPublisherId, ...session } of sessions) {
        expectedSessions.push({
          ...session,
          kind: 'publish',
          provider: providers.get(String(session.token_id)) ?? 'github',
          client_metadata_json: '{}',
        });
      }

      expect(db.prepare('SELECT * FROM npm_oidc_sessions ORDER BY token_id').all()).toEqual(
        expectedSessions,
      );
      expect(
        db
          .prepare('SELECT token_id, workload_id FROM npm_oidc_session_workloads ORDER BY token_id')
          .all(),
      ).toEqual([
        { token_id: 'session-a', workload_id: 'wl_AAAAAAAAAAAAAAAAAAAAA' },
        { token_id: 'session-b', workload_id: 'wl_AAAAAAAAAAAAAAAAAAAAA' },
        { token_id: 'session-circleci', workload_id: 'wl_EEEEEEEEEEEEEEEEEEEEE' },
        { token_id: 'session-stage', workload_id: 'wl_DDDDDDDDDDDDDDDDDDDDD' },
        { token_id: 'session-uuid', workload_id: 'wl_b12d3a456426614174000' },
      ]);
    } finally {
      db.close();
    }
  });

  it('archives every trusted publisher and drops the old and helper tables', () => {
    const { db, trustedPublishers } = migratedDatabase();
    try {
      expect(trustedPublishers).toHaveLength(16);
      expect(db.prepare('SELECT * FROM npm_trusted_publishers_archive ORDER BY id').all()).toEqual(
        trustedPublishers,
      );
      for (const name of [
        'npm_trusted_publishers',
        'npm_oidc_session_tp_map',
        'npm_oidc_sessions_new',
        'npm_oidc_replay_nonces_new',
        'idx_npm_trusted_publishers_identity',
      ]) {
        expect({ name, exists: schemaObjectExists(db, name) }).toEqual({ name, exists: false });
      }

      expect(
        db
          .prepare(
            "SELECT count(*) AS count FROM pragma_foreign_key_list('npm_trusted_publishers_archive')",
          )
          .get(),
      ).toEqual({ count: 0 });

      // The archive has no foreign keys, so deleting a package keeps its rows.
      db.exec("DELETE FROM npm_packages WHERE name = 'pkg-a'");
      expect(
        db
          .prepare(
            "SELECT count(*) AS count FROM npm_trusted_publishers_archive WHERE package_name = 'pkg-a'",
          )
          .get(),
      ).toEqual({ count: 2 });
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('creates the expected indexes and triggers', () => {
    const { db } = migratedDatabase();
    try {
      expect(indexNames(db, 'workloads')).toEqual([
        'idx_workloads_created',
        'idx_workloads_identity',
        'idx_workloads_match',
      ]);
      expect(indexNames(db, 'npm_workload_grants')).toEqual([
        'idx_npm_workload_grants_organization',
        'idx_npm_workload_grants_package',
        'idx_npm_workload_grants_workload_organization',
        'idx_npm_workload_grants_workload_package',
      ]);
      expect(indexNames(db, 'npm_oidc_sessions')).toEqual(['idx_npm_oidc_sessions_expires']);
      expect(indexNames(db, 'npm_oidc_session_workloads')).toEqual([
        'idx_npm_oidc_session_workloads_workload',
      ]);
      expect(indexNames(db, 'npm_oidc_replay_nonces')).toEqual([
        'idx_npm_oidc_replay_nonces_expires',
      ]);
      expect(
        db
          .prepare(
            "SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger' AND (name LIKE '%oidc_session%') ORDER BY name",
          )
          .all(),
      ).toEqual([
        { name: 'npm_oidc_sessions_token_insert_check', tbl_name: 'npm_oidc_sessions' },
        { name: 'npm_oidc_sessions_token_update_check', tbl_name: 'npm_oidc_sessions' },
        { name: 'npm_tokens_oidc_session_update_check', tbl_name: 'npm_tokens' },
      ]);
    } finally {
      db.close();
    }
  });

  it('enforces the OIDC session token triggers after the rebuild', () => {
    const { db } = migratedDatabase();
    try {
      db.exec(`
        INSERT INTO npm_tokens (id, name, token_prefix, token_hash, token_mask, kind, readonly, expires_at)
        VALUES ('install-token', 'install', 'p-install', 'h-install', 'm-install', 'oidc_session', 1, ${SESSION_EXPIRES_AT});
      `);
      expect(() =>
        db.exec(`
          INSERT INTO npm_oidc_sessions (token_id, kind, provider, provider_subject_hash, repository, expires_at)
          VALUES ('install-token', 'install', 'vercel', 'subject', 'acme/web', ${SESSION_EXPIRES_AT + 1})
        `),
      ).toThrow(/matching expiry/);
      expect(() =>
        db.exec(`
          INSERT INTO npm_oidc_sessions (token_id, kind, provider, provider_subject_hash, repository, expires_at)
          VALUES ('tok-admin', 'install', 'vercel', 'subject', 'acme/web', ${SESSION_EXPIRES_AT})
        `),
      ).toThrow(/matching expiry/);
      db.exec(`
        INSERT INTO npm_oidc_sessions (token_id, kind, provider, provider_subject_hash, repository, client_metadata_json, expires_at)
        VALUES ('install-token', 'install', 'vercel', 'subject', 'acme/web', '{"deploymentId":"dpl_1"}', ${SESSION_EXPIRES_AT})
      `);

      expect(() =>
        db.exec("UPDATE npm_tokens SET kind = 'automation' WHERE id = 'session-a'"),
      ).toThrow(/cannot drift/);
      expect(() =>
        db.exec("UPDATE npm_tokens SET expires_at = 1 WHERE id = 'install-token'"),
      ).toThrow(/cannot drift/);
      expect(() =>
        db.exec("UPDATE npm_oidc_sessions SET expires_at = 1 WHERE token_id = 'session-a'"),
      ).toThrow(/matching expiry/);
      db.exec("UPDATE npm_tokens SET revoked_at = 1 WHERE id = 'session-a'");
    } finally {
      db.close();
    }
  });

  it('enforces the new constraints and cascades', () => {
    const { db } = migratedDatabase();
    try {
      // Replay nonces accept Vercel and keep existing rows.
      expect(db.prepare('SELECT * FROM npm_oidc_replay_nonces').all()).toEqual([
        {
          provider: 'github',
          issuer: 'https://token.actions.githubusercontent.com',
          subject_hash: 'subject',
          jti_hash: 'jti',
          expires_at: 2000,
          created_at: 1000,
        },
      ]);
      db.exec(
        "INSERT INTO npm_oidc_replay_nonces (provider, issuer, subject_hash, jti_hash, expires_at) VALUES ('vercel', 'https://oidc.vercel.com/acme', 's', 'j', 10)",
      );
      expect(() =>
        db.exec(
          "INSERT INTO npm_oidc_replay_nonces (provider, issuer, subject_hash, jti_hash, expires_at) VALUES ('bitbucket', 'i', 's', 'j', 10)",
        ),
      ).toThrow(/CHECK constraint failed/);

      // Workloads: provider and duplicate identity checks.
      /**
       * Inserts a Vercel-shaped workload with the given id, provider, and claims.
       */
      const insertWorkload = (
        id: string,
        provider: string,
        claims = '{"owner_id":"team_1","project_id":"prj_1"}',
      ) =>
        db.exec(
          `INSERT INTO workloads (id, name, provider, claims_json, subject_owner_id, subject_id, audience)
           VALUES ('${id}', 'Vercel', '${provider}', '${claims}', 'team_1', 'prj_1', '${AUDIENCE}')`,
        );
      insertWorkload('wl_vercel', 'vercel');
      expect(() => insertWorkload('wl_vercel_dup', 'vercel')).toThrow(/UNIQUE constraint failed/);
      expect(() => insertWorkload('wl_bitbucket', 'bitbucket')).toThrow(/CHECK constraint failed/);
      expect(() => insertWorkload('wl_array', 'vercel', '[]')).toThrow(/CHECK constraint failed/);

      // Grants: target XOR, actions check, partial unique indexes.
      db.exec(
        "INSERT INTO npm_organizations (id, slug, scope, display_name) VALUES ('org_1', 'acme', '@acme', 'Acme')",
      );
      db.exec(
        "INSERT INTO npm_workload_grants (id, workload_id, organization_id, permission) VALUES ('wg_org', 'wl_vercel', 'org_1', 'read')",
      );
      db.exec(
        "INSERT INTO npm_workload_grants (id, workload_id, package_name, permission) VALUES ('wg_pkg', 'wl_vercel', 'pkg-a', 'read')",
      );
      for (const statement of [
        "INSERT INTO npm_workload_grants (id, workload_id, organization_id, permission) VALUES ('x1', 'wl_vercel', 'org_1', 'read')",
        "INSERT INTO npm_workload_grants (id, workload_id, package_name, permission) VALUES ('x2', 'wl_vercel', 'pkg-a', 'read')",
        "INSERT INTO npm_workload_grants (id, workload_id, permission) VALUES ('x3', 'wl_vercel', 'read')",
        "INSERT INTO npm_workload_grants (id, workload_id, package_name, organization_id, permission) VALUES ('x4', 'wl_vercel', 'pkg-b', 'org_1', 'read')",
        "INSERT INTO npm_workload_grants (id, workload_id, package_name, permission) VALUES ('x5', 'wl_vercel', 'pkg-b', 'publish')",
        "INSERT INTO npm_workload_grants (id, workload_id, package_name, permission, allow_stage) VALUES ('x6', 'wl_vercel', 'pkg-b', 'read', 1)",
        "INSERT INTO npm_workload_grants (id, workload_id, package_name, permission) VALUES ('x7', 'wl_vercel', 'pkg-b', 'manage')",
      ]) {
        expect(() => db.exec(statement)).toThrow(/constraint failed/);
      }

      // Deleting a workload removes its grants and session links; sessions stay.
      db.exec("DELETE FROM workloads WHERE id = 'wl_AAAAAAAAAAAAAAAAAAAAA'");
      expect(
        db
          .prepare(
            "SELECT count(*) AS count FROM npm_workload_grants WHERE workload_id = 'wl_AAAAAAAAAAAAAAAAAAAAA'",
          )
          .get(),
      ).toEqual({ count: 0 });
      expect(
        db
          .prepare(
            "SELECT count(*) AS count FROM npm_oidc_session_workloads WHERE token_id = 'session-a'",
          )
          .get(),
      ).toEqual({ count: 0 });
      expect(
        db
          .prepare("SELECT count(*) AS count FROM npm_oidc_sessions WHERE token_id = 'session-a'")
          .get(),
      ).toEqual({
        count: 1,
      });

      // Deleting a session token removes the session and its links.
      db.exec("DELETE FROM npm_tokens WHERE id = 'session-stage'");
      expect(
        db
          .prepare(
            "SELECT count(*) AS count FROM npm_oidc_session_workloads WHERE token_id = 'session-stage'",
          )
          .get(),
      ).toEqual({ count: 0 });

      // Deleting a package or organization removes their grants.
      db.exec("DELETE FROM npm_packages WHERE name = 'pkg-e'");
      db.exec("DELETE FROM npm_organizations WHERE id = 'org_1'");
      expect(
        db
          .prepare(
            "SELECT id FROM npm_workload_grants WHERE package_name = 'pkg-e' OR organization_id = 'org_1' ORDER BY id",
          )
          .all(),
      ).toEqual([]);

      // Deleting the creating token keeps the grant.
      db.exec("DELETE FROM npm_tokens WHERE id = 'tok-admin'");
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('applies cleanly to a database without trusted publishers', () => {
    const db = databaseBeforeWorkloadsMigration();
    try {
      applyWorkloadsMigration(db);
      expect(db.prepare('SELECT count(*) AS count FROM workloads').get()).toEqual({ count: 0 });
      expect(
        db.prepare('SELECT count(*) AS count FROM npm_trusted_publishers_archive').get(),
      ).toEqual({ count: 0 });
    } finally {
      db.close();
    }
  });

  it('only archives enabled trusted publishers that would violate a workload constraint', () => {
    const db = databaseBeforeWorkloadsMigration();
    try {
      db.exec("INSERT INTO npm_packages (name, normalized_name) VALUES ('pkg-a', 'pkg-a')");
      insertTrustedPublishers(db, [
        {
          id: 'tp_VALIDVALIDVALIDVALID1',
          package_name: 'pkg-a',
          claims_json: '{"repository":"acme/valid"}',
        },
        {
          id: 'tp_EMPTYAUDIENCE0000000',
          package_name: 'pkg-a',
          claims_json: '{"repository":"acme/a"}',
          audience: '',
        },
        {
          id: 'tp_LONGAUDIENCE00000000',
          package_name: 'pkg-a',
          claims_json: '{"repository":"acme/b"}',
          audience: 'a'.repeat(201),
        },
        {
          id: 'tp_LONGREPOID0000000000',
          package_name: 'pkg-a',
          claims_json: '{"repository":"acme/c"}',
          repository_id: '1'.repeat(129),
        },
        {
          id: 'tp_LONGOWNERID000000000',
          package_name: 'pkg-a',
          claims_json: '{"repository":"acme/d"}',
          repository_owner_id: '1'.repeat(129),
        },
        {
          id: 'tp_EMPTYREPOID00000000',
          package_name: 'pkg-a',
          claims_json: '{"repository":"acme/e"}',
          repository_id: '',
        },
        {
          id: 'tp_ARRAYCLAIMS000000000',
          package_name: 'pkg-a',
          claims_json: '[]',
          repository_id: '300',
        },
        {
          id: 'tp_HUGECLAIMS0000000000',
          package_name: 'pkg-a',
          claims_json: JSON.stringify({ repository: 'x'.repeat(4000) }),
          repository_id: '301',
        },
      ]);

      applyWorkloadsMigration(db);

      expect(db.prepare('SELECT id FROM workloads ORDER BY id').all()).toEqual([
        { id: 'wl_VALIDVALIDVALIDVALID1' },
      ]);
      expect(db.prepare('SELECT id FROM npm_workload_grants ORDER BY id').all()).toEqual([
        { id: 'tp_VALIDVALIDVALIDVALID1' },
      ]);
      expect(
        db.prepare('SELECT count(*) AS count FROM npm_trusted_publishers_archive').get(),
      ).toEqual({ count: 8 });
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }
  });
});
