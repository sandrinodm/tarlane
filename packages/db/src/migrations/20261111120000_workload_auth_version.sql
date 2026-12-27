-- Authorization version of a workload. Every change that reduces what a
-- workload's sessions may do bumps it, in the same statement as the change
-- (triggers below, so no writer can forget). A token exchange reads the
-- version together with the grants and writes its session in a batch that
-- aborts when the version moved, so an exchange racing a disable, a grant
-- removal, a selector change or `npm trust revoke` cannot mint a token.
--
-- Only reductions bump: the WHEN clauses skip enabling a workload, raising
-- its read token lifetime, upgrading a grant (read to publish, more actions),
-- unarchiving an organization, renames and `last_exchanged_at`, so those
-- never refuse an exchange in flight (its replay nonce is already spent).
-- Selector, identity and audience changes always bump, whatever their
-- direction. The dashboard's "Revoke sessions" bumps the version itself.
--
-- Existing rows start at version 0; nothing else needs backfilling.
-- The CHECK doubles as an abort primitive: a batch statement that sets
-- auth_version to -1 on a matching row fails with this constraint name and
-- rolls the whole batch back (see `isWorkloadGuardViolation`).
ALTER TABLE workloads ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 0
  CONSTRAINT workloads_auth_version_check CHECK (auth_version >= 0);

-- Disable, a shorter read token lifetime, or a selector, identity or audience change.
CREATE TRIGGER workloads_auth_version_bump
AFTER UPDATE OF enabled, claims_json, audience, provider, subject_owner_id, subject_id, read_token_ttl_seconds
ON workloads
FOR EACH ROW
WHEN (NEW.enabled = 0 AND OLD.enabled <> 0)
  OR NEW.claims_json IS NOT OLD.claims_json
  OR NEW.audience IS NOT OLD.audience
  OR NEW.provider IS NOT OLD.provider
  OR NEW.subject_owner_id IS NOT OLD.subject_owner_id
  OR NEW.subject_id IS NOT OLD.subject_id
  OR NEW.read_token_ttl_seconds < OLD.read_token_ttl_seconds
BEGIN
  UPDATE workloads SET auth_version = auth_version + 1 WHERE id = NEW.id;
END;

-- Grant removal (also by cascade from a package, organization or workload).
CREATE TRIGGER npm_workload_grants_auth_version_delete
AFTER DELETE ON npm_workload_grants
FOR EACH ROW
BEGIN
  UPDATE workloads SET auth_version = auth_version + 1 WHERE id = OLD.workload_id;
END;

-- Grant reductions: publish to read, a removed action, or a moved target.
CREATE TRIGGER npm_workload_grants_auth_version_update
AFTER UPDATE OF workload_id, permission, allow_publish, allow_stage, allow_dist_tag, package_name, organization_id
ON npm_workload_grants
FOR EACH ROW
WHEN NEW.workload_id IS NOT OLD.workload_id
  OR NEW.package_name IS NOT OLD.package_name
  OR NEW.organization_id IS NOT OLD.organization_id
  OR (OLD.permission = 'publish' AND NEW.permission <> 'publish')
  OR NEW.allow_publish < OLD.allow_publish
  OR NEW.allow_stage < OLD.allow_stage
  OR NEW.allow_dist_tag < OLD.allow_dist_tag
BEGIN
  UPDATE workloads SET auth_version = auth_version + 1 WHERE id IN (OLD.workload_id, NEW.workload_id);
END;

-- Archiving an organization, or changing its scope, changes what its grants cover.
CREATE TRIGGER npm_organizations_workload_auth_version
AFTER UPDATE OF status, scope ON npm_organizations
FOR EACH ROW
WHEN NEW.scope IS NOT OLD.scope
  OR (NEW.status IS NOT OLD.status AND NEW.status <> 'active')
BEGIN
  UPDATE workloads SET auth_version = auth_version + 1
  WHERE id IN (SELECT workload_id FROM npm_workload_grants WHERE organization_id = NEW.id);
END;
