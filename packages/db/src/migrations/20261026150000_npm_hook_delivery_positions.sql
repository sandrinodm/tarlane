-- Per-hook delivery positions: each hook tracks the last change sequence it
-- was delivered (or definitively failed), so a slow or hanging endpoint only
-- delays itself instead of stalling a single global dispatch cursor. Existing
-- hooks continue from the global cursor; new hooks are initialized by the
-- application to the current newest change so they never replay history.
ALTER TABLE npm_hooks ADD COLUMN delivered_seq INTEGER NOT NULL DEFAULT 0;

UPDATE npm_hooks
SET delivered_seq = coalesce((SELECT last_seq FROM npm_hook_cursor WHERE id = 'default'), 0);
