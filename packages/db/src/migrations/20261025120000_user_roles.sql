-- Dashboard roles. Existing users keep full access as administrators; new
-- users default to members (read access plus their own tokens and sessions).
ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('admin', 'member'));
