-- Records which identity provider session a dashboard session came from so
-- identity-provider-initiated logout can end it. Existing sessions keep NULLs
-- and are never matched by provider logout requests.
ALTER TABLE user_sessions ADD COLUMN login_provider TEXT
  CONSTRAINT user_sessions_login_provider_check CHECK (login_provider IS NULL OR login_provider IN ('google', 'github', 'okta', 'auth0'));
ALTER TABLE user_sessions ADD COLUMN provider_subject TEXT;
ALTER TABLE user_sessions ADD COLUMN provider_session_id TEXT;
ALTER TABLE user_sessions ADD COLUMN auth_time INTEGER;

-- Finds sessions by provider session id (Auth0 sid) and by provider subject.
CREATE INDEX idx_user_sessions_provider_session ON user_sessions(login_provider, provider_session_id);
CREATE INDEX idx_user_sessions_provider_subject ON user_sessions(login_provider, provider_subject);

-- Consumed logout token and token revocation request identifiers used for
-- replay protection. Only a hash of the jti is stored.
CREATE TABLE auth_logout_token_replays (
  provider TEXT NOT NULL
    CONSTRAINT auth_logout_token_replays_provider_check CHECK (provider IN ('okta', 'auth0')),
  issuer TEXT NOT NULL,
  jti_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (provider, issuer, jti_hash)
) STRICT;

-- Supports cleanup of expired replay records.
CREATE INDEX idx_auth_logout_token_replays_expires ON auth_logout_token_replays(expires_at);
