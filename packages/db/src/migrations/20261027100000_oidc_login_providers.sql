-- Allows Okta and Auth0 sign-in identities. SQLite cannot alter a CHECK
-- constraint, so user_identities is rebuilt with the wider provider list. No
-- other table references it, and existing rows are copied unchanged.
CREATE TABLE user_identities_new (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('google', 'github', 'okta', 'auth0')),
  provider_subject TEXT NOT NULL,
  email TEXT NOT NULL,
  email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
  provider_claims_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(provider_claims_json)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE (provider, provider_subject)
) STRICT;

INSERT INTO user_identities_new (
  id, user_id, provider, provider_subject, email, email_verified,
  provider_claims_json, created_at, updated_at
)
SELECT
  id, user_id, provider, provider_subject, email, email_verified,
  provider_claims_json, created_at, updated_at
FROM user_identities;

DROP TABLE user_identities;
ALTER TABLE user_identities_new RENAME TO user_identities;

CREATE INDEX idx_user_identities_user ON user_identities(user_id);
CREATE INDEX idx_user_identities_email ON user_identities(email);
