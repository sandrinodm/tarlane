-- Public keys are retained before use after this upgrade. Historical keys cannot
-- be recovered from signatures: deploy and run maintenance with the previous
-- secret first, then rotate, or import its public key before discarding it.
CREATE TABLE npm_registry_signing_keys (
  key_id TEXT PRIMARY KEY NOT NULL,
  public_key TEXT NOT NULL
);
