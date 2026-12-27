import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { URL } from 'node:url';
import { expect, it } from 'vite-plus/test';

/**
 * Manifest JSON of one version of the scoped fixture package.
 */
function manifest(version: string, extra: object) {
  return JSON.stringify({ name: '@s/p', version, ...extra });
}

it('backfills existing packages before initializing the hook cursor on upgrade', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(
      readFileSync(new URL('../migrations/20260505090502_initial.sql', import.meta.url), 'utf8'),
    );
    db.exec(`
      INSERT INTO npm_packages (name, normalized_name, metadata_rev, updated_at)
      VALUES ('existing-private', 'existing-private', '3-private', 123),
             ('existing-public', 'existing-public', '7-public', 456);
    `);
    db.exec(
      readFileSync(
        new URL('../migrations/20261004120000_npm_registry_compat.sql', import.meta.url),
        'utf8',
      ),
    );
    expect(
      db.prepare('SELECT package_name, metadata_rev FROM npm_package_changes ORDER BY seq').all(),
    ).toEqual([
      { package_name: 'existing-private', metadata_rev: '3-private' },
      { package_name: 'existing-public', metadata_rev: '7-public' },
    ]);
    expect(db.prepare('SELECT last_seq FROM npm_hook_cursor').get()).toEqual({ last_seq: 2 });
    db.exec("UPDATE npm_packages SET metadata_rev = '8-new' WHERE name = 'existing-public'");
    expect(
      db.prepare('SELECT seq, metadata_rev FROM npm_package_changes WHERE seq > 2').all(),
    ).toEqual([{ seq: 3, metadata_rev: '8-new' }]);
  } finally {
    db.close();
  }
});

it('repairs an already applied compatibility migration without duplicating history or skipping pending events', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(
      readFileSync(new URL('../migrations/20260505090502_initial.sql', import.meta.url), 'utf8'),
    );
    db.exec("INSERT INTO npm_packages (name, normalized_name) VALUES ('legacy', 'legacy')");
    db.exec(
      readFileSync(
        new URL('../migrations/20261004120000_npm_registry_compat.sql', import.meta.url),
        'utf8',
      ),
    );
    // Rebuild the empty change-feed baseline that the repair migration fixes, keeping the triggers.
    db.exec('DELETE FROM npm_package_changes; UPDATE npm_hook_cursor SET last_seq = 0');
    db.exec("INSERT INTO npm_packages (name, normalized_name) VALUES ('recent', 'recent')");
    const repair = readFileSync(
      new URL('../migrations/20261007150000_npm_change_feed_baseline.sql', import.meta.url),
      'utf8',
    );
    db.exec(repair);
    db.exec(repair);
    expect(db.prepare('SELECT package_name FROM npm_package_changes ORDER BY seq').all()).toEqual([
      { package_name: 'recent' },
      { package_name: 'legacy' },
    ]);
    expect(db.prepare('SELECT last_seq FROM npm_hook_cursor').get()).toEqual({ last_seq: 0 });
  } finally {
    db.close();
  }
});

it('backfills existing hooks with the global dispatch cursor when adding delivery positions', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(
      readFileSync(new URL('../migrations/20260505090502_initial.sql', import.meta.url), 'utf8'),
    );
    db.exec(
      readFileSync(
        new URL('../migrations/20261004120000_npm_registry_compat.sql', import.meta.url),
        'utf8',
      ),
    );
    db.exec(
      "INSERT INTO npm_hooks (id, type, name, endpoint, secret) VALUES ('h1', 'package', 'p', 'https://x.test', 's')",
    );
    db.exec('UPDATE npm_hook_cursor SET last_seq = 7');
    db.exec(
      readFileSync(
        new URL('../migrations/20261026150000_npm_hook_delivery_positions.sql', import.meta.url),
        'utf8',
      ),
    );

    expect(db.prepare('SELECT delivered_seq FROM npm_hooks').get()).toEqual({ delivered_seq: 7 });
  } finally {
    db.close();
  }
});

it('rewrites existing packages, publishers and sessions without losing rows', () => {
  const db = new DatabaseSync(':memory:');
  const insertVersion = (version: string, scripts: object, claimed: boolean) => {
    db.prepare(
      `INSERT INTO npm_package_versions
         (package_name, version, status, manifest_json, abbreviated_manifest_json)
       VALUES ('@s/p', ?, 'active', ?, ?)`,
    ).run(
      version,
      manifest(version, { scripts }),
      manifest(version, { hasInstallScript: claimed }),
    );
  };
  try {
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(
      readFileSync(new URL('../migrations/20260505090502_initial.sql', import.meta.url), 'utf8'),
    );
    db.exec("INSERT INTO npm_packages (name, normalized_name) VALUES ('@s/p', '@s/p')");
    insertVersion('1.0.0', { test: 'x' }, false);
    insertVersion('2.0.0', { postinstall: 'x' }, false);
    db.exec(`
      INSERT INTO npm_dist_tags (package_name, tag, version) VALUES ('@s/p', 'latest', '2.0.0');
      UPDATE npm_packages SET latest_version = '2.0.0';
      INSERT INTO npm_attachments
        (id, package_name, version, kind, attachment_name, r2_key, length, sha1, sha512_integrity)
      VALUES ('a1', '@s/p', '1.0.0', 'tarball', '@s/p-1.0.0.tgz', 'k1', 1, 'x', 'x'),
             ('a2', '@s/p', '2.0.0', 'tarball', 'p-2.0.0.tgz', 'k2', 1, 'x', 'x');
      INSERT INTO npm_search_tokens (token, package_name, version)
      VALUES ('t', '@s/p', '1.0.0'), ('t', '@s/p', '2.0.0');
      INSERT INTO npm_tokens (id, name, token_prefix, token_hash, token_mask, kind, expires_at)
      VALUES ('tok', 'n', 'p', 'h', 'm', 'oidc_session', 9);
      INSERT INTO npm_trusted_publishers (id, package_name, provider, claims_json, audience)
      VALUES ('tp', '@s/p', 'gitlab', '{"project_path":"s/p"}', 'npm:x');
      INSERT INTO npm_oidc_sessions
        (token_id, trusted_publisher_id, provider_subject_hash, repository, expires_at)
      VALUES ('tok', 'tp', 'sub', 's/p', 9);
      INSERT INTO npm_oidc_replay_nonces (provider, issuer, subject_hash, jti_hash, expires_at, created_at)
      VALUES ('gitlab', 'https://gitlab.com', 'sub', 'jti', 9, 5);
    `);

    const migration = readFileSync(
      new URL('../migrations/20261004120000_npm_registry_compat.sql', import.meta.url),
      'utf8',
    );
    db.exec(`BEGIN;\n${migration}\nCOMMIT;`);

    expect(db.prepare('SELECT id, attachment_name FROM npm_attachments ORDER BY id').all()).toEqual(
      [
        { id: 'a1', attachment_name: 'p-1.0.0.tgz' },
        { id: 'a2', attachment_name: 'p-2.0.0.tgz' },
      ],
    );
    expect(
      db
        .prepare(
          `SELECT version, json_type(abbreviated_manifest_json, '$.hasInstallScript') AS script
           FROM npm_package_versions ORDER BY version`,
        )
        .all(),
    ).toEqual([
      { version: '1.0.0', script: null },
      { version: '2.0.0', script: 'true' },
    ]);
    expect(db.prepare('SELECT version FROM npm_search_tokens').all()).toEqual([
      { version: '2.0.0' },
    ]);
    expect(
      db
        .prepare('SELECT id, provider, claims_json, permissions_json FROM npm_trusted_publishers')
        .all(),
    ).toEqual([
      {
        id: 'tp',
        provider: 'gitlab',
        claims_json: '{"project_path":"s/p"}',
        permissions_json: '["createPackage","createStagedPackage"]',
      },
    ]);
    expect(
      db.prepare('SELECT token_id, trusted_publisher_id, expires_at FROM npm_oidc_sessions').all(),
    ).toEqual([{ token_id: 'tok', trusted_publisher_id: 'tp', expires_at: 9 }]);
    expect(
      db
        .prepare('SELECT provider, jti_hash, expires_at, created_at FROM npm_oidc_replay_nonces')
        .all(),
    ).toEqual([{ provider: 'gitlab', jti_hash: 'jti', expires_at: 9, created_at: 5 }]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    db.close();
  }
});
