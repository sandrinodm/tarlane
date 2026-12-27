-- Staging the first version of a package reserves its name with a `private`
-- placeholder row. Activation has to tell that placeholder default apart from a
-- visibility somebody chose, and cleanup must not drop a chosen one.
--
-- 1 means `visibility` is only the placeholder default, so the first version
-- decides it. Staging sets the flag when it inserts the placeholder. The trigger
-- clears it in the same statement as any visibility write, so no writer (npm
-- access, dashboard, activation) can forget.
ALTER TABLE npm_packages ADD COLUMN visibility_pending INTEGER NOT NULL DEFAULT 0
  CONSTRAINT npm_packages_visibility_pending_check CHECK (visibility_pending IN (0, 1));

-- Existing placeholders: private, no version, waiting for review, and no audit
-- event since the row was created that shows a visibility change or an earlier
-- version. Every other row keeps its stored visibility.
UPDATE npm_packages SET visibility_pending = 1
WHERE visibility = 'private'
  AND NOT EXISTS (SELECT 1 FROM npm_package_versions WHERE package_name = npm_packages.name)
  AND EXISTS (SELECT 1 FROM npm_staged_versions WHERE package_name = npm_packages.name)
  AND NOT EXISTS (
    SELECT 1 FROM audit_logs
    WHERE audit_logs.artifact_kind = 'npm_package'
      AND audit_logs.artifact_name = npm_packages.name
      AND audit_logs.created_at >= npm_packages.created_at
      AND audit_logs.event_type IN (
        'npm.package.visibility.changed', 'npm.package.publish', 'npm.package.purge'
      )
  );

CREATE TRIGGER npm_packages_visibility_decided
AFTER UPDATE OF visibility ON npm_packages
FOR EACH ROW
WHEN NEW.visibility_pending = 1
BEGIN
  UPDATE npm_packages SET visibility_pending = 0 WHERE name = NEW.name;
END;
