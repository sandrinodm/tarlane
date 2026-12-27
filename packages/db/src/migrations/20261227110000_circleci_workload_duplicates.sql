-- CircleCI matches a job that uses any configured context, so the order of
-- context-ids carries no meaning. The workloads migration grouped trusted
-- publishers by their raw claims, so the same identity stored with its contexts
-- in another order became a second workload. This merges those duplicates and
-- stores the canonical claims the application writes (lowercase, distinct,
-- sorted context ids).
--
-- Only enabled workloads are merged. Every enabled duplicate already matches the
-- same tokens and an exchange unites their grants, so the merged workload gives
-- exactly the access they gave together. Disabled workloads stay separate, with
-- their own grants: merging one could activate grants that are switched off.
-- A group that would exceed the limit of 200 grants per workload also stays as
-- it is.

-- Canonical claims of each CircleCI workload with a valid context list, and the
-- workload it is merged into (itself when there is nothing to merge). Dashboard
-- workloads survive first, because `npm trust revoke` deletes the other origins
-- with their last grant.
CREATE TABLE workload_merges (
  workload_id TEXT PRIMARY KEY,
  survivor_id TEXT NOT NULL,
  claims_json TEXT NOT NULL
) STRICT;

INSERT INTO workload_merges (workload_id, survivor_id, claims_json)
WITH canonical AS (
  SELECT
    w.id, w.audience, w.subject_owner_id, w.subject_id, w.enabled, w.origin, w.created_at,
    json_set(
      w.claims_json,
      '$."oidc.circleci.com/context-ids"',
      json((
        SELECT json_group_array(context_id)
        FROM (
          SELECT DISTINCT lower(value) AS context_id
          FROM json_each(w.claims_json, '$."oidc.circleci.com/context-ids"')
          ORDER BY context_id
        )
      ))
    ) AS claims_json
  FROM workloads AS w
  WHERE w.provider = 'circleci'
    AND json_type(w.claims_json, '$."oidc.circleci.com/context-ids"') = 'array'
    AND NOT EXISTS (
      SELECT 1
      FROM json_each(w.claims_json, '$."oidc.circleci.com/context-ids"')
      WHERE type <> 'text'
    )
)
SELECT
  id,
  CASE WHEN enabled = 1 THEN
    first_value(id) OVER (
      PARTITION BY audience, subject_owner_id, subject_id, claims_json, enabled
      ORDER BY origin = 'dashboard' DESC, created_at, id
    )
  ELSE id END,
  claims_json
FROM canonical;

UPDATE workload_merges SET survivor_id = workload_id
WHERE survivor_id IN (
  SELECT m.survivor_id
  FROM workload_merges AS m
  JOIN npm_workload_grants AS g ON g.workload_id = m.workload_id
  GROUP BY m.survivor_id
  HAVING count(DISTINCT coalesce('package:' || g.package_name, 'organization:' || g.organization_id)) > 200
);

-- Every grant of a merged group, with the grant that is kept for its target and
-- the union of the actions. Publish grants are kept before read grants, so an id
-- shown by `npm trust list` stays valid where possible.
CREATE TABLE workload_grant_merges (
  grant_id TEXT PRIMARY KEY,
  kept_id TEXT NOT NULL,
  survivor_id TEXT NOT NULL,
  allow_publish INTEGER NOT NULL,
  allow_stage INTEGER NOT NULL,
  allow_dist_tag INTEGER NOT NULL
) STRICT;

INSERT INTO workload_grant_merges (
  grant_id, kept_id, survivor_id, allow_publish, allow_stage, allow_dist_tag
)
SELECT
  g.id,
  first_value(g.id) OVER (
    PARTITION BY m.survivor_id, g.package_name, g.organization_id
    ORDER BY g.permission = 'publish' DESC, g.workload_id = m.survivor_id DESC, g.created_at, g.id
  ),
  m.survivor_id,
  max(g.allow_publish) OVER (PARTITION BY m.survivor_id, g.package_name, g.organization_id),
  max(g.allow_stage) OVER (PARTITION BY m.survivor_id, g.package_name, g.organization_id),
  max(g.allow_dist_tag) OVER (PARTITION BY m.survivor_id, g.package_name, g.organization_id)
FROM npm_workload_grants AS g
JOIN workload_merges AS m ON m.workload_id = g.workload_id
WHERE m.survivor_id IN (SELECT survivor_id FROM workload_merges WHERE survivor_id <> workload_id);

DELETE FROM npm_workload_grants
WHERE id IN (SELECT grant_id FROM workload_grant_merges WHERE grant_id <> kept_id);

UPDATE npm_workload_grants SET
  workload_id = merged.survivor_id,
  permission = CASE
    WHEN merged.allow_publish + merged.allow_stage + merged.allow_dist_tag > 0 THEN 'publish'
    ELSE 'read'
  END,
  allow_publish = merged.allow_publish,
  allow_stage = merged.allow_stage,
  allow_dist_tag = merged.allow_dist_tag
FROM workload_grant_merges AS merged
WHERE merged.grant_id = npm_workload_grants.id AND merged.grant_id = merged.kept_id;

-- Live sessions follow, so revoking the merged workload still revokes them.
INSERT OR IGNORE INTO npm_oidc_session_workloads (token_id, workload_id)
SELECT links.token_id, m.survivor_id
FROM npm_oidc_session_workloads AS links
JOIN workload_merges AS m ON m.workload_id = links.workload_id
WHERE m.survivor_id <> m.workload_id;

-- An install session already lives no longer than the shortest lifetime of its
-- matching workloads.
UPDATE workloads SET
  read_token_ttl_seconds = merged.read_token_ttl_seconds,
  description = coalesce(workloads.description, merged.description),
  created_at = merged.created_at,
  updated_at = merged.updated_at,
  last_exchanged_at = merged.last_exchanged_at
FROM (
  SELECT
    m.survivor_id,
    min(w.read_token_ttl_seconds) AS read_token_ttl_seconds,
    min(w.description) AS description,
    min(w.created_at) AS created_at,
    max(w.updated_at) AS updated_at,
    max(w.last_exchanged_at) AS last_exchanged_at
  FROM workload_merges AS m
  JOIN workloads AS w ON w.id = m.workload_id
  GROUP BY m.survivor_id
  HAVING count(*) > 1
) AS merged
WHERE merged.survivor_id = workloads.id;

INSERT INTO audit_logs (id, event_type, actor_type, target_type, target_id, payload_json)
SELECT
  'evt_' || lower(hex(randomblob(10))),
  'workload.delete',
  'system',
  'workload',
  w.id,
  json_object(
    'workloadId', w.id,
    'name', w.name,
    'provider', w.provider,
    'origin', w.origin,
    'reason', 'duplicate_merged',
    'mergedIntoWorkloadId', m.survivor_id
  )
FROM workload_merges AS m
JOIN workloads AS w ON w.id = m.workload_id
WHERE m.survivor_id <> m.workload_id;

DELETE FROM workloads
WHERE id IN (SELECT workload_id FROM workload_merges WHERE survivor_id <> workload_id);

-- An identity can still have several rows (disabled ones, or a group over the
-- grant limit), but only one may hold the canonical claims. An enabled row takes
-- them first; when another row already holds them, nothing changes.
UPDATE workloads SET claims_json = chosen.claims_json
FROM (
  SELECT
    m.workload_id,
    m.claims_json,
    row_number() OVER (
      PARTITION BY w.audience, w.subject_owner_id, w.subject_id, m.claims_json
      ORDER BY w.enabled DESC, w.created_at, w.id
    ) AS position,
    max(w.claims_json = m.claims_json) OVER (
      PARTITION BY w.audience, w.subject_owner_id, w.subject_id, m.claims_json
    ) AS taken
  FROM workload_merges AS m
  JOIN workloads AS w ON w.id = m.workload_id
) AS chosen
WHERE chosen.workload_id = workloads.id AND chosen.position = 1 AND chosen.taken = 0;

DROP TABLE workload_grant_merges;
DROP TABLE workload_merges;
