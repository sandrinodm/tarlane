-- A dashboard user is pinned to the first subject linked for each provider, but
-- only (provider, provider_subject) was unique, so two concurrent first sign-ins
-- with different subjects could both insert an identity and both keep access.
--
-- Existing duplicates are resolved by the rule the application already
-- intended: the earliest identity wins (smallest created_at, then smallest id).
-- created_at has seconds precision, so in a real race both rows usually carry
-- the same created_at and the survivor is decided by the id, which is random:
-- the tie-break is arbitrary and may keep the subject the user does not use.
-- The removed subject (and only it) then has to be re-linked by an
-- administrator, exactly as for any second subject of the same provider.
--
-- Only the later identity rows for the same (user_id, provider) are deleted,
-- together with the live dashboard sessions those removed subjects signed in
-- with (matched on user_id, login_provider and provider_subject), so a subject
-- that should have been pinned out does not keep access until its session
-- expires. Users, tokens, audit rows and every other session are untouched.
DELETE FROM user_sessions
WHERE EXISTS (
  SELECT 1
  FROM user_identities removed
  WHERE removed.user_id = user_sessions.user_id
    AND removed.provider = user_sessions.login_provider
    AND removed.provider_subject = user_sessions.provider_subject
    AND EXISTS (
      SELECT 1
      FROM user_identities earlier
      WHERE earlier.user_id = removed.user_id
        AND earlier.provider = removed.provider
        AND (
          earlier.created_at < removed.created_at
          OR (earlier.created_at = removed.created_at AND earlier.id < removed.id)
        )
    )
);

DELETE FROM user_identities
WHERE EXISTS (
  SELECT 1
  FROM user_identities earlier
  WHERE earlier.user_id = user_identities.user_id
    AND earlier.provider = user_identities.provider
    AND (
      earlier.created_at < user_identities.created_at
      OR (earlier.created_at = user_identities.created_at AND earlier.id < user_identities.id)
    )
);

-- Enforces one identity per user and provider in the database.
CREATE UNIQUE INDEX uidx_user_identities_user_provider ON user_identities(user_id, provider);
