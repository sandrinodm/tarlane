-- Abort primitive for npm D1 batches. A batch that must only apply when a
-- condition still holds starts with
--   INSERT INTO npm_batch_guards (reason) SELECT '<reason>' WHERE NOT (<condition>)
-- The CHECK (0) rejects every row, so when the condition no longer holds the
-- insert fails with the constraint name `npm_revision_guard` and D1 rolls the
-- whole batch back. When it holds, the SELECT yields no row and nothing is
-- written. The table therefore stays empty and has no triggers.
--
-- New table only; no existing data is touched.
CREATE TABLE npm_batch_guards (
  reason TEXT NOT NULL CONSTRAINT npm_revision_guard CHECK (0)
) STRICT;
