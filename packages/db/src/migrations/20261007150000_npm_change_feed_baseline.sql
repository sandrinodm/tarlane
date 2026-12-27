-- Repair registries that already applied the compatibility migration before
-- it included a baseline. New installations already have these rows. Leave
-- the hook cursor untouched so no pending real events can be skipped.
INSERT INTO npm_package_changes (package_name, metadata_rev)
SELECT name, metadata_rev
FROM npm_packages
WHERE NOT EXISTS (
  SELECT 1 FROM npm_package_changes WHERE package_name = npm_packages.name
)
ORDER BY name;
