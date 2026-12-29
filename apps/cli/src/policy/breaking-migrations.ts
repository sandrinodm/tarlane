/**
 * D1 migrations that Worker code from before them cannot run against. The release manifest marks
 * them, `tarlane upgrade` asks for a maintenance window, and `tarlane rollback` refuses to cross
 * them.
 */
export const KNOWN_BREAKING_MIGRATIONS: ReadonlySet<string> = new Set([
  '20261004120000_npm_registry_compat.sql',
  '20261027100000_oidc_login_providers.sql',
  '20261028100000_workloads.sql',
  '20261111100000_docker_review_fixes.sql',
]);
