# Reporting a vulnerability

Please use [GitHub private vulnerability reporting](https://github.com/sandrinodm/tarlane/security/advisories/new)
for security issues. If private reporting is unavailable, ask the maintainer
for a private channel in a public issue without disclosing details.

Include the affected revision, the deployment mode, the expected behavior and
what you observed in a disposable local environment. Redact tokens, cookies,
identity claims, credentials and private package names. Please keep reports
private while the issue is reviewed.

## Operating a registry

Use a separate Cloudflare stage for testing. Restrict access to deployment
credentials and D1 and R2 backups. Configure a sign-in provider, verify the
first administrator's email and review grants before admitting users.
Prefer [workload identity](https://sandrinodm.github.io/tarlane/workloads/) for CI.
If a credential is exposed, revoke it, review the [audit log](https://sandrinodm.github.io/tarlane/audit-logs/)
and rotate affected secrets. Removing a secret from a file does not invalidate it.
