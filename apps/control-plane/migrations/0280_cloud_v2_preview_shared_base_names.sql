-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- zeros-expand-exception: widen-check Retain all existing namespaces and admit preview lease names.
ALTER TABLE cloud_v2_shared_bases
  DROP CONSTRAINT cloud_v2_shared_bases_name_check,
  ADD CONSTRAINT cloud_v2_shared_bases_name_check CHECK (
    name ~ '^zeros-(alpha|production|development|local-[a-f0-9]{24}|dev-[a-z0-9]{8}-[0-9a-f]{12})-base-[0-9a-f]{12}(-r[1-9][0-9]{0,2})?$'
  );
