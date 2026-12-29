-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Keep COST 300 on replacement so PostgreSQL filters by workspace before evaluating access. CREATE OR REPLACE otherwise resets it to 100.
ALTER FUNCTION public.organization_plan_rules(uuid) COST 300;
