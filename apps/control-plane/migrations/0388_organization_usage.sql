-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

CREATE TABLE organization_usage (
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('connection_messages','storage_bytes')),
  scope uuid NOT NULL,
  hour_start timestamptz NOT NULL,
  amount bigint NOT NULL CHECK (amount BETWEEN 0 AND 9007199254740991),
  observed_at timestamptz NOT NULL,
  PRIMARY KEY (org_id,kind,hour_start,scope),
  CHECK (isfinite(observed_at) AND hour_start=date_trunc('hour',observed_at,'UTC'))
);
CREATE INDEX organization_usage_latest_drive ON organization_usage(org_id,scope,hour_start DESC)
  WHERE kind='storage_bytes';

ALTER TABLE organization_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_usage FORCE ROW LEVEL SECURITY;
CREATE POLICY organization_usage_system ON organization_usage USING (app_is_system());

-- zeros-expand-exception: privilege-tightening Only the function below may record usage for the application.
REVOKE ALL ON organization_usage FROM PUBLIC, zeros_app;
GRANT SELECT ON organization_usage TO zeros_app;

-- Accept numeric so a fractional argument is rejected before any bigint conversion.
CREATE FUNCTION record_usage(target_org uuid, usage_kind text, counter_id uuid, total numeric, observed timestamptz)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  bucket timestamptz;
BEGIN
  PERFORM public.app_require_system();
  IF target_org IS NULL OR counter_id IS NULL OR usage_kind IS NULL OR usage_kind NOT IN ('connection_messages','storage_bytes')
    OR total IS NULL OR total NOT BETWEEN 0 AND 9007199254740991 OR total <> trunc(total)
    OR observed IS NULL OR NOT isfinite(observed) OR observed > statement_timestamp() + interval '5 minutes' THEN
    RAISE EXCEPTION 'invalid usage observation' USING ERRCODE='22023';
  END IF;
  bucket := date_trunc('hour',observed,'UTC');
  IF usage_kind='connection_messages' AND statement_timestamp() >= bucket + interval '1 hour' + interval '48 hours' THEN
    RAISE EXCEPTION 'message hour closed' USING ERRCODE='22023';
  END IF;

  INSERT INTO public.organization_usage AS current_usage(org_id,kind,scope,hour_start,amount,observed_at)
    VALUES(target_org,usage_kind,counter_id,bucket,total::bigint,observed)
    ON CONFLICT (org_id,kind,hour_start,scope) DO UPDATE
      SET amount=excluded.amount, observed_at=excluded.observed_at
      WHERE (usage_kind='connection_messages' AND excluded.amount > current_usage.amount)
         OR (usage_kind='storage_bytes' AND excluded.observed_at > current_usage.observed_at);
END;
$$;
-- zeros-expand-exception: privilege-tightening Limit the new function to the application role.
REVOKE ALL ON FUNCTION record_usage(uuid,text,uuid,numeric,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION record_usage(uuid,text,uuid,numeric,timestamptz) TO zeros_app;
