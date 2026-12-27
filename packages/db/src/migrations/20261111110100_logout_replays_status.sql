-- A consumed Okta revocation token identifier is now pending until its
-- revocation has committed, so a retry of a request whose revocation failed
-- repeats the revocation instead of being acknowledged. The target the pending
-- request resolved (first writer wins) is kept so the retry cannot be steered
-- to another user.
--
-- Rows that exist when this runs are marked completed (the column default):
-- they are short lived (expiry plus 60 seconds) and their original outcome is
-- unknown, which is the behaviour they had before.
ALTER TABLE auth_logout_token_replays ADD COLUMN status TEXT NOT NULL DEFAULT 'completed'
  CONSTRAINT auth_logout_token_replays_status_check CHECK (status IN ('pending', 'completed'));
ALTER TABLE auth_logout_token_replays ADD COLUMN target_user_id TEXT;
ALTER TABLE auth_logout_token_replays ADD COLUMN target_subject_format TEXT
  CONSTRAINT auth_logout_token_replays_subject_format_check CHECK (target_subject_format IS NULL OR target_subject_format IN ('email', 'iss_sub'));
