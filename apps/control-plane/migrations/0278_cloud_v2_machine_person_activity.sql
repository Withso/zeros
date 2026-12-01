-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

ALTER TABLE cloud_v2_workspaces ADD COLUMN machine_person_activity_at timestamptz;

SELECT set_config('app.system','on',true), set_config('app.cloud_execution_protocol','1',true);

UPDATE cloud_v2_workspaces
SET machine_person_activity_at = now()
WHERE state IN ('creating', 'starting', 'running');

SELECT set_config('app.system','',true), set_config('app.cloud_execution_protocol','',true);
