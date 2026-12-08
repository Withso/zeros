-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- zeros-expand-exception: widen-check Retain 0.154.0 caches and admit each exact keeper version that seals them.
ALTER TABLE cloud_codex_auth_caches
  DROP CONSTRAINT cloud_codex_auth_caches_runtime_version_check,
  ADD CONSTRAINT cloud_codex_auth_caches_runtime_version_check CHECK (
    runtime_version ~ '^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$'
  );
