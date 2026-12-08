-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- A relay app client admitted under a process lease (cloud/process-lease.ts, CLOUD_V2_RELAY_CLIENT_LEASE): live while
-- that lease is, without renewing expires_at. A lapsed lease leaves the row to expire by its own time, which the next
-- admission treats as unknown activity, as it does a missed renewal. Writers that do not know the column leave it NULL.
ALTER TABLE cloud_worker_runtime_clients ADD COLUMN process_id uuid;
CREATE INDEX cloud_worker_runtime_clients_process ON cloud_worker_runtime_clients(process_id) WHERE process_id IS NOT NULL;
-- Moving or repairing this process's confirmed clients finds them by client id alone.
CREATE INDEX cloud_worker_runtime_clients_client ON cloud_worker_runtime_clients(client_id);
