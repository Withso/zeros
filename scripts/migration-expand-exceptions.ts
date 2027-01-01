import { createHash } from "node:crypto";

// Each reviewed migration lists its exact exempted statements by rule.
const reviewed: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  "0400_cloud_sweep_plans.sql": {
    "organization-cloud": [`CREATE OR REPLACE FUNCTION cloud_organization_enabled(o public.organizations) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT public.cloud_organization_enabled_with_rules(o,
    CASE WHEN o.is_personal THEN public.organization_plan_rules(o.id)
         ELSE public.organization_plan_rules(o.id) END)
$$;`],
  },
  "0406_drive_cloud_off.sql": {
    "privilege-tightening": [`REVOKE ALL ON FUNCTION end_cloud_drive_access() FROM PUBLIC;`],
  },
  "0396_drive_tickets.sql": {
    "privilege-tightening": [`REVOKE ALL ON FUNCTION end_drive_access() FROM PUBLIC;`],
  },
  "0395_organization_limits.sql": {
    "privilege-tightening": [
      `REVOKE ALL ON organization_cloud_usage, organization_limit_notes FROM PUBLIC, zeros_app;`,
      `REVOKE ALL ON FUNCTION cloud_usage_periods(uuid,timestamptz,timestamptz,interval,boolean), organization_cloud_count(uuid,jsonb), organization_cloud_counts(uuid[],jsonb), organization_work_check(uuid,jsonb,jsonb) FROM PUBLIC;`,
    ],
  },
  "0388_organization_usage.sql": {
    "privilege-tightening": [
      `REVOKE ALL ON organization_usage FROM PUBLIC, zeros_app;`,
      `REVOKE ALL ON FUNCTION record_usage(uuid,text,uuid,numeric,timestamptz) FROM PUBLIC;`,
    ],
  },
  "0404_cloud_v2_small_backups.sql": {
    "privilege-tightening": [`REVOKE ALL ON FUNCTION retire_cloud_v2_small_backups() FROM PUBLIC;`],
  },
  "0390_cloud_awake_observations.sql": {
    "privilege-tightening": [
      `REVOKE ALL ON FUNCTION cloud_awake_seen(uuid,uuid), cloud_awake_stopped(uuid,text,timestamptz), cloud_awake_cpus(uuid,text,integer) FROM PUBLIC;`,
    ],
  },
  "0387_ops_organization_plans.sql": {
    "privilege-tightening": [
      `REVOKE ALL ON FUNCTION organization_plan_revision(uuid), organization_internal_issue(uuid), set_organization_plan(uuid,organization_plan_id,timestamptz,bigint,text) FROM PUBLIC;`,
    ],
  },
  "0386_organization_plan_access.sql": {},
  "0385_cloud_awake_periods.sql": {
    "awake-erasure": [
      `CREATE FUNCTION erase_cloud_awake_organization() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  DELETE FROM public.cloud_awake_periods WHERE org_id=OLD.id;
  DELETE FROM public.cloud_first_uses WHERE org_id=OLD.id;
  RETURN NULL;
END;
$$;`,
    ],
    "privilege-tightening": [
      `REVOKE ALL ON cloud_awake_periods, cloud_first_uses FROM PUBLIC, zeros_app;`,
      `REVOKE ALL ON FUNCTION record_cloud_awake_edge(), record_cloud_first_message(), record_cloud_first_person_activity(), erase_cloud_awake_person(), erase_cloud_awake_organization() FROM PUBLIC, zeros_app;`,
    ],
  },
  "0384_organization_plan_notices.sql": {
    "plan-membership": [`CREATE OR REPLACE TRIGGER zz_cloud_v2_worker_session AFTER INSERT OR DELETE OR UPDATE ON organization_members
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_worker_session('o', 'org_id', 'org_id', 'user_id', 'role', 'created_at');`],
  },
  "0382_organization_plans.sql": {
    "privilege-tightening": [
      `REVOKE ALL ON organization_plans, organization_plan_changes FROM PUBLIC, zeros_app;`,
      `REVOKE ALL ON SEQUENCE organization_plan_changes_id_seq FROM PUBLIC, zeros_app;`,
      `REVOKE ALL ON FUNCTION organization_plan_at(uuid,timestamptz), record_organization_plan_change(), guard_organization_plan_history(), purge_organization_plan_actor(uuid) FROM PUBLIC;`,
    ],
    "truncate-guard": [
      `CREATE TRIGGER organization_plan_history_no_truncate BEFORE TRUNCATE ON organization_plan_changes
  FOR EACH STATEMENT EXECUTE FUNCTION guard_organization_plan_history();`,
    ],
  },
  "0376_cloud_v2_prompt_begun_interrupted.sql": {
    "prompt-fence-begun": [`CREATE OR REPLACE FUNCTION fence_cloud_v2_prompts() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE failed_start boolean;
BEGIN
  IF NEW.state = 'deleted' THEN
    DELETE FROM public.cloud_v2_prompt_chats WHERE workspace_id = NEW.id;
  ELSIF NEW.access_epoch <> OLD.access_epoch OR NEW.state = 'deleting' THEN
    failed_start := NEW.state = 'failed' OR OLD.state = 'failed' OR (NEW.state = 'stopping'
      AND coalesce(NEW.error_code IN ('execution_first_boot_failed','activation_boot_failed','activation_timeout'), false));
    -- Nobody asked to cancel what a rights change cuts off, so it must not read as a Stop. A failed start stays
    -- cancelled: start_failed is only read there. It says that the message never ran, so a turn that had begun when its
    -- workspace failed is interrupted instead.
    UPDATE public.cloud_v2_prompt_outbox
      SET state = CASE WHEN cancel_requested OR (failed_start AND begun_at IS NULL) OR NEW.state = 'deleting' THEN 'cancelled' ELSE 'interrupted' END,
          cancel_requested = cancel_requested OR (failed_start AND begun_at IS NULL) OR NEW.state = 'deleting', payload = NULL, payload_bytes = 0,
          terminal_at = clock_timestamp(), updated_at = clock_timestamp(), start_failed = failed_start AND begun_at IS NULL
      WHERE workspace_id = NEW.id AND state IN ('queued','inboxed','dispatching','accepted');
  ELSIF NEW.state = 'stopping' AND OLD.state <> 'failed' THEN
    -- Existing explicit workspace Stop also fences sends accepted before it. Only recovery and the auto-heal move a
    -- failed workspace to stopping, never a person's Stop: what was sent before, during a Stop that failed included,
    -- keeps its wake.
    -- A later send may request one wake after this stop finishes.
    UPDATE public.cloud_v2_prompt_chats c SET epoch = epoch + 1
      WHERE workspace_id = NEW.id AND EXISTS (SELECT 1 FROM public.cloud_v2_prompt_outbox p
        WHERE p.workspace_id = c.workspace_id AND p.chat_id = c.chat_id AND p.state IN ('queued','inboxed','dispatching','accepted'));
    UPDATE public.cloud_v2_prompt_outbox
      SET cancel_requested = true, wake_after_stop = false,
          state = CASE WHEN state IN ('queued','inboxed') THEN 'cancelled' ELSE state END,
          terminal_at = CASE WHEN state IN ('queued','inboxed') THEN clock_timestamp() ELSE terminal_at END,
          cancel_cause = CASE WHEN cancel_requested THEN cancel_cause
            ELSE nullif(current_setting('app.prompt_cancel_cause', true), '') END,
          updated_at = clock_timestamp()
      WHERE workspace_id = NEW.id AND state IN ('queued','inboxed','dispatching','accepted');
  END IF;
  PERFORM pg_notify('zeros_cloud_v2_prompts', NEW.id::text);
  RETURN NEW;
END;
$$;`],
  },
  "0375_cloud_v2_bot_model_selection.sql": {
    "bot-model-selection": [`CREATE OR REPLACE FUNCTION cloud_v2_bot_identity_immutable() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  editable constant text[] := ARRAY['agent','model','effort','fast','revision','updated_at'];
  machine uuid;
  retry_id text;
BEGIN
  IF NOT app_is_system() OR OLD.owner_user_id IS DISTINCT FROM app_current_user()
     OR OLD.org_id::text IS DISTINCT FROM current_setting('app.bot_org_id',true)
     OR current_setting('app.bot_model_change',true) IS DISTINCT FROM (OLD.id::text || ':' || OLD.revision::text)
     OR NEW.revision <> OLD.revision + 1 OR OLD.lifecycle <> 'active'
     OR (to_jsonb(NEW) - editable) IS DISTINCT FROM (to_jsonb(OLD) - editable)
     OR NEW.agent NOT IN ('claude','cursor')
  THEN
    RAISE EXCEPTION 'Bot identity is immutable' USING ERRCODE = '42501';
  END IF;

  -- Profiles predating the explicit binding still use their first turn.
  machine := coalesce(OLD.parent_workspace_id,
    (SELECT workspace_id FROM cloud_v2_bot_turns WHERE bot_id=OLD.id AND ordinal=1));
  IF nullif(current_setting('app.bot_retry_turn',true),'') IS NOT NULL THEN
    SELECT t.id::text INTO retry_id FROM cloud_v2_bot_turns t JOIN cloud_v2_workspaces w ON w.id=t.workspace_id
      JOIN cloud_v2_prompt_outbox p ON p.workspace_id=w.id AND p.chat_id=t.chat_id::text AND p.user_message_id=t.id::text
      WHERE t.bot_id=OLD.id AND t.id::text=current_setting('app.bot_retry_turn',true)
        AND t.ordinal=(SELECT max(ordinal) FROM cloud_v2_bot_turns WHERE bot_id=OLD.id)
        AND w.id=machine AND w.bot_parent->>'chatId'=t.chat_id::text AND w.state='failed'
        AND t.reply IS NULL AND p.begun_at IS NULL AND p.cancel_cause IS NULL
        AND (p.start_failed OR (p.state IN ('queued','inboxed') AND NOT p.cancel_requested));
    IF retry_id IS NULL THEN RAISE EXCEPTION 'Bot retry changed' USING ERRCODE = '42501'; END IF;
  END IF;
  IF retry_id IS NULL AND EXISTS (SELECT 1 FROM cloud_v2_bot_queue WHERE bot_id=OLD.id AND message IS NOT NULL)
     AND (
       EXISTS (SELECT 1 FROM cloud_v2_bot_queue WHERE bot_id=OLD.id AND message IS NOT NULL AND editing)
       OR NOT EXISTS (
         SELECT 1 FROM (SELECT id,choice FROM cloud_v2_bot_queue WHERE bot_id=OLD.id
           AND message IS NOT NULL ORDER BY position LIMIT 1) q
         WHERE q.id::text=current_setting('app.bot_queue_head',true)
           AND q.choice=jsonb_build_object('agent',NEW.agent,'model',NEW.model,'effort',NEW.effort,'fast',NEW.fast)
       )
     ) THEN
    RAISE EXCEPTION 'Bot queue changed' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM cloud_v2_workspaces w
    WHERE w.id=machine AND (
      w.org_id=OLD.org_id AND w.creator_user_id=OLD.owner_user_id AND w.private_owner_user_id=OLD.owner_user_id
      AND w.bot_parent->>'id'=OLD.id::text
      AND w.bot_parent->>'chatId'=coalesce(OLD.parent_chat_id,
        (SELECT chat_id FROM cloud_v2_bot_turns WHERE bot_id=OLD.id AND ordinal=1))::text
      AND w.execution_mode<>'active' AND w.project_id IS NOT DISTINCT FROM OLD.project_id
      AND w.archived_at IS NULL AND (
        w.state IN ('running','starting','stopping','stopped','failed','deleted')
        OR (w.state='creating' AND NEW.agent=OLD.agent AND NEW.fast=OLD.fast)
      )
    ) IS NOT TRUE
  ) OR EXISTS (
    SELECT 1 FROM cloud_v2_prompt_outbox p WHERE p.workspace_id=machine
      AND p.state IN ('queued','inboxed','dispatching','accepted')
      AND (NOT p.cancel_requested OR p.cancel_cause IS DISTINCT FROM 'user')
      AND p.user_message_id IS DISTINCT FROM retry_id
  ) THEN
    RAISE EXCEPTION 'Bot is not idle' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;`],
  },
  "0389_sign_in_notice.sql": {
    "widen-check": [`ALTER TABLE security_notification_outbox
  DROP CONSTRAINT security_notification_outbox_template_check,
  ADD CONSTRAINT security_notification_outbox_template_check CHECK (template IN (
    'account_identity_disabled', 'account_recovered',
    'sessions_revoked', 'organization_access_revoked',
    'account_deletion_scheduled', 'account_deletion_restored',
    'account_deletion_completed', 'organization_deletion_scheduled',
    'organization_deletion_restored', 'organization_deletion_completed',
    'signed_in'
  )) NOT VALID;`],
  },
  "0370_agent_handover_results.sql": {
    "widen-check": [`ALTER TABLE cloud_v2_prompt_outbox
  DROP CONSTRAINT cloud_v2_prompt_outbox_sender_credential_kind_check,
  ADD CONSTRAINT cloud_v2_prompt_outbox_sender_credential_kind_check CHECK (sender_credential_kind IN ('api_key','workspace_token','agent_handover','agent_result')) NOT VALID;`],
  },
  "0365_cloud_takes_agent_handovers.sql": {
    "widen-check": [`ALTER TABLE cloud_v2_prompt_outbox
  DROP CONSTRAINT cloud_v2_prompt_outbox_sender_credential_kind_check,
  ADD CONSTRAINT cloud_v2_prompt_outbox_sender_credential_kind_check CHECK (sender_credential_kind IN ('api_key','workspace_token','agent_handover')) NOT VALID;`],
  },
  "0356_cloud_v2_file_link_folders.sql": {
    "widen-check": [`ALTER TABLE cloud_v2_file_link_paths
  DROP CONSTRAINT cloud_v2_file_link_paths_path_check,
  ADD CONSTRAINT cloud_v2_file_link_paths_path_check CHECK (char_length(path) BETWEEN 1 AND 512 AND path !~ '(^|/)([.]|/|$)' AND path !~ '[ .](/|$)' AND path !~ '[[:cntrl:]\\\\]');`,
      `ALTER TABLE cloud_v2_file_links
  DROP CONSTRAINT cloud_v2_file_links_waiting_check,
  ADD CONSTRAINT cloud_v2_file_links_waiting_check CHECK (waiting IN ('worker_unsupported','git_busy','worker_error'));`],
  },
  "0355_cloud_workspace_commands.sql": {
    "widen-check": [`ALTER TABLE local_command_requests
  DROP CONSTRAINT local_command_requests_check1,
  ADD CONSTRAINT local_command_requests_open_target CHECK (phase='terminal' OR (sender_user_id IS NOT NULL AND message_sequence IS NOT NULL
    AND chat_epoch IS NOT NULL AND binding_generation IS NOT NULL AND (target_kind='workspace' AND target_workspace_id IS NOT NULL
      OR target_kind<>'workspace' AND target_device_id IS NOT NULL AND target_registration_id IS NOT NULL AND target_instance_id IS NOT NULL))) NOT VALID;`],
  },
  "0352_cloud_v2_prompt_rights_interrupted.sql": {
    "prompt-fence-interrupted": [`CREATE OR REPLACE FUNCTION fence_cloud_v2_prompts() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE failed_start boolean;
BEGIN
  IF NEW.state = 'deleted' THEN
    DELETE FROM public.cloud_v2_prompt_chats WHERE workspace_id = NEW.id;
  ELSIF NEW.access_epoch <> OLD.access_epoch OR NEW.state = 'deleting' THEN
    failed_start := NEW.state = 'failed' OR OLD.state = 'failed' OR (NEW.state = 'stopping'
      AND coalesce(NEW.error_code IN ('execution_first_boot_failed','activation_boot_failed','activation_timeout'), false));
    -- Nobody asked to cancel what a rights change cuts off, so it must not read as a Stop. A failed start stays
    -- cancelled: start_failed is only read there.
    UPDATE public.cloud_v2_prompt_outbox
      SET state = CASE WHEN cancel_requested OR failed_start OR NEW.state = 'deleting' THEN 'cancelled' ELSE 'interrupted' END,
          cancel_requested = cancel_requested OR failed_start OR NEW.state = 'deleting', payload = NULL, payload_bytes = 0,
          terminal_at = clock_timestamp(), updated_at = clock_timestamp(), start_failed = failed_start
      WHERE workspace_id = NEW.id AND state IN ('queued','inboxed','dispatching','accepted');
  ELSIF NEW.state = 'stopping' AND OLD.state <> 'failed' THEN
    -- Existing explicit workspace Stop also fences sends accepted before it. Only recovery and the auto-heal move a
    -- failed workspace to stopping, never a person's Stop: what was sent before, during a Stop that failed included,
    -- keeps its wake.
    -- A later send may request one wake after this stop finishes.
    UPDATE public.cloud_v2_prompt_chats c SET epoch = epoch + 1
      WHERE workspace_id = NEW.id AND EXISTS (SELECT 1 FROM public.cloud_v2_prompt_outbox p
        WHERE p.workspace_id = c.workspace_id AND p.chat_id = c.chat_id AND p.state IN ('queued','inboxed','dispatching','accepted'));
    UPDATE public.cloud_v2_prompt_outbox
      SET cancel_requested = true, wake_after_stop = false,
          state = CASE WHEN state IN ('queued','inboxed') THEN 'cancelled' ELSE state END,
          terminal_at = CASE WHEN state IN ('queued','inboxed') THEN clock_timestamp() ELSE terminal_at END,
          cancel_cause = CASE WHEN cancel_requested THEN cancel_cause
            ELSE nullif(current_setting('app.prompt_cancel_cause', true), '') END,
          updated_at = clock_timestamp()
      WHERE workspace_id = NEW.id AND state IN ('queued','inboxed','dispatching','accepted');
  END IF;
  PERFORM pg_notify('zeros_cloud_v2_prompts', NEW.id::text);
  RETURN NEW;
END;
$$;`],
  },
  "0317_cloud_v2_prompt_cancel_cause.sql": {
    "prompt-fence-cancel-cause": [`CREATE OR REPLACE FUNCTION fence_cloud_v2_prompts() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.state = 'deleted' THEN
    DELETE FROM public.cloud_v2_prompt_chats WHERE workspace_id = NEW.id;
  ELSIF NEW.access_epoch <> OLD.access_epoch OR NEW.state = 'deleting' THEN
    UPDATE public.cloud_v2_prompt_outbox
      SET state = 'cancelled', cancel_requested = true, payload = NULL, payload_bytes = 0,
          terminal_at = clock_timestamp(), updated_at = clock_timestamp(),
          start_failed = NEW.state = 'failed' OR OLD.state = 'failed' OR (NEW.state = 'stopping'
            AND coalesce(NEW.error_code IN ('execution_first_boot_failed','activation_boot_failed','activation_timeout'), false))
      WHERE workspace_id = NEW.id AND state IN ('queued','inboxed','dispatching','accepted');
  ELSIF NEW.state = 'stopping' AND OLD.state <> 'failed' THEN
    -- Existing explicit workspace Stop also fences sends accepted before it. Only recovery and the auto-heal move a
    -- failed workspace to stopping, never a person's Stop: what was sent before, during a Stop that failed included,
    -- keeps its wake.
    -- A later send may request one wake after this stop finishes.
    UPDATE public.cloud_v2_prompt_chats c SET epoch = epoch + 1
      WHERE workspace_id = NEW.id AND EXISTS (SELECT 1 FROM public.cloud_v2_prompt_outbox p
        WHERE p.workspace_id = c.workspace_id AND p.chat_id = c.chat_id AND p.state IN ('queued','inboxed','dispatching','accepted'));
    UPDATE public.cloud_v2_prompt_outbox
      SET cancel_requested = true, wake_after_stop = false,
          state = CASE WHEN state IN ('queued','inboxed') THEN 'cancelled' ELSE state END,
          terminal_at = CASE WHEN state IN ('queued','inboxed') THEN clock_timestamp() ELSE terminal_at END,
          cancel_cause = CASE WHEN cancel_requested THEN cancel_cause
            ELSE nullif(current_setting('app.prompt_cancel_cause', true), '') END,
          updated_at = clock_timestamp()
      WHERE workspace_id = NEW.id AND state IN ('queued','inboxed','dispatching','accepted');
  END IF;
  PERFORM pg_notify('zeros_cloud_v2_prompts', NEW.id::text);
  RETURN NEW;
END;
$$;`],
  },
  "0308_cloud_v2_team_change_parts.sql": {
    "team-change-parts": [`CREATE OR REPLACE FUNCTION notify_cloud_v2_team_rows() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE target uuid; part text := CASE WHEN TG_TABLE_NAME IN
  ('cloud_v2_workspaces','cloud_v2_github_workspaces','cloud_v2_workspace_followers','cloud_v2_workspace_pins')
  THEN ':detail' ELSE ':history' END;
BEGIN
  IF TG_TABLE_NAME='cloud_v2_workspace_presence' THEN
    IF TG_OP='INSERT' THEN
      FOR target IN SELECT DISTINCT workspace_id FROM new_rows LOOP
        PERFORM pg_notify('zeros_cloud_v2_presence',target::text);
      END LOOP;
    ELSE
      FOR target IN SELECT DISTINCT workspace_id FROM old_rows LOOP
        PERFORM pg_notify('zeros_cloud_v2_presence',target::text);
      END LOOP;
    END IF;
  ELSIF TG_TABLE_NAME='cloud_v2_workspaces' THEN
    IF TG_OP='UPDATE' THEN
      FOR target IN SELECT n.id FROM new_rows n JOIN old_rows o USING(id)
        WHERE ROW(n.name,n.title,n.number,n.repository,n.branch,n.base_branch,n.state,n.error_code,n.archived_at,
          n.creator_user_id,n.created_by_user_id,n.created_by_session_id,n.boat_sandbox_id,n.computer_build_id,n.source_pending,
          n.setup_status,n.agent_cost_usd,n.agent_cost_turns,n.agent_cost_estimated_turns)
        IS DISTINCT FROM ROW(o.name,o.title,o.number,o.repository,o.branch,o.base_branch,o.state,o.error_code,o.archived_at,
          o.creator_user_id,o.created_by_user_id,o.created_by_session_id,o.boat_sandbox_id,o.computer_build_id,o.source_pending,
          o.setup_status,o.agent_cost_usd,o.agent_cost_turns,o.agent_cost_estimated_turns) LOOP
        PERFORM pg_notify('zeros_cloud_v2_team_part',target::text||part);
        PERFORM pg_notify('zeros_cloud_v2_team',target::text);
      END LOOP;
    ELSIF TG_OP='DELETE' THEN
      FOR target IN SELECT DISTINCT id FROM old_rows LOOP
        PERFORM pg_notify('zeros_cloud_v2_team_part',target::text||part);
        PERFORM pg_notify('zeros_cloud_v2_team',target::text);
      END LOOP;
    ELSE
      FOR target IN SELECT DISTINCT id FROM new_rows LOOP
        PERFORM pg_notify('zeros_cloud_v2_team_part',target::text||part);
        PERFORM pg_notify('zeros_cloud_v2_team',target::text);
      END LOOP;
    END IF;
  ELSIF TG_OP='UPDATE' AND TG_TABLE_NAME='cloud_v2_prompt_outbox' THEN
    FOR target IN SELECT DISTINCT n.workspace_id FROM new_rows n JOIN old_rows o USING(workspace_id,user_message_id)
      WHERE ROW(n.state,n.cancel_requested) IS DISTINCT FROM ROW(o.state,o.cancel_requested) LOOP
      PERFORM pg_notify('zeros_cloud_v2_team_part',target::text||part);
        PERFORM pg_notify('zeros_cloud_v2_team',target::text);
    END LOOP;
  ELSIF TG_OP='UPDATE' AND TG_TABLE_NAME='cloud_v2_prompt_chats' THEN
    FOR target IN SELECT DISTINCT n.workspace_id FROM new_rows n JOIN old_rows o USING(workspace_id,chat_id)
      WHERE ROW(n.epoch,n.next_sequence,n.stop_acked_epoch) IS DISTINCT FROM ROW(o.epoch,o.next_sequence,o.stop_acked_epoch) LOOP
      PERFORM pg_notify('zeros_cloud_v2_team_part',target::text||part);
        PERFORM pg_notify('zeros_cloud_v2_team',target::text);
    END LOOP;
  ELSIF TG_OP='UPDATE' AND TG_TABLE_NAME='cloud_v2_chat_edits' THEN
    FOR target IN SELECT DISTINCT n.workspace_id FROM new_rows n JOIN old_rows o USING(workspace_id,chat_id)
      WHERE n.version IS DISTINCT FROM o.version LOOP
      PERFORM pg_notify('zeros_cloud_v2_team_part',target::text||part);
        PERFORM pg_notify('zeros_cloud_v2_team',target::text);
    END LOOP;
  ELSIF TG_OP='UPDATE' THEN
    FOR target IN SELECT workspace_id FROM old_rows UNION SELECT workspace_id FROM new_rows LOOP
      PERFORM pg_notify('zeros_cloud_v2_team_part',target::text||part);
        PERFORM pg_notify('zeros_cloud_v2_team',target::text);
    END LOOP;
  ELSIF TG_OP='DELETE' THEN
    FOR target IN SELECT DISTINCT workspace_id FROM old_rows LOOP
      PERFORM pg_notify('zeros_cloud_v2_team_part',target::text||part);
        PERFORM pg_notify('zeros_cloud_v2_team',target::text);
    END LOOP;
  ELSE
    FOR target IN SELECT DISTINCT workspace_id FROM new_rows LOOP
      PERFORM pg_notify('zeros_cloud_v2_team_part',target::text||part);
        PERFORM pg_notify('zeros_cloud_v2_team',target::text);
    END LOOP;
  END IF;
  RETURN NULL;
END;
$$;`],
  },
  "0307_cloud_v2_catalog_hint_scope.sql": {
    "catalog-hint-scope": [`CREATE OR REPLACE FUNCTION notify_cloud_v2_catalog_row() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE target uuid; organization uuid; change text; person uuid; extra jsonb := '{}'::jsonb;
BEGIN
  IF TG_TABLE_NAME='cloud_v2_workspaces' THEN
    IF TG_OP='DELETE' THEN
      target:=OLD.id; organization:=OLD.org_id; change:='deleted';
    ELSE
      target:=NEW.id; organization:=NEW.org_id;
      IF TG_OP='INSERT' THEN change:='created';
      ELSIF NEW.state='deleted' THEN change:='deleted';
      ELSIF ROW(NEW.state,NEW.error_code) IS DISTINCT FROM ROW(OLD.state,OLD.error_code) THEN change:='lifecycle';
      ELSE change:='document'; END IF;
      IF TG_OP='UPDATE' AND OLD.org_id IS DISTINCT FROM NEW.org_id THEN
        INSERT INTO public.security_events(kind,org_id,payload)
          SELECT 'organization.data_changed',o.id,jsonb_build_object('resource','cloud_workspace','workspaceId',target,'change','deleted')
          FROM public.organizations o WHERE o.id=OLD.org_id;
      END IF;
    END IF;
  ELSE
    IF TG_OP='DELETE' THEN target:=OLD.workspace_id; ELSE target:=NEW.workspace_id; END IF;
    SELECT org_id INTO organization FROM public.cloud_v2_workspaces WHERE id=target;
    change:=CASE WHEN TG_TABLE_NAME='cloud_v2_github_workspaces' THEN 'pull_request' ELSE 'document' END;
    IF TG_NAME='catalog_github_upstream_update' THEN extra:=jsonb_build_object('detail',false); END IF;
    IF TG_TABLE_NAME='cloud_v2_workspace_pins' THEN
      IF TG_OP='DELETE' THEN person:=OLD.user_id;
      ELSIF TG_OP='INSERT' OR OLD.user_id=NEW.user_id THEN person:=NEW.user_id; END IF;
      SELECT u.id INTO person FROM public.users u WHERE u.id=person;
    END IF;
    IF TG_OP='UPDATE' AND OLD.workspace_id IS DISTINCT FROM NEW.workspace_id THEN
      INSERT INTO public.security_events(kind,org_id,user_id,payload)
        SELECT 'organization.data_changed',w.org_id,person,jsonb_build_object('resource','cloud_workspace','workspaceId',w.id,'change',change)
        FROM public.cloud_v2_workspaces w JOIN public.organizations o ON o.id=w.org_id WHERE w.id=OLD.workspace_id;
    END IF;
  END IF;
  -- An organization cascade needs no catalog hint after the organization is gone.
  INSERT INTO public.security_events(kind,org_id,user_id,payload)
    SELECT 'organization.data_changed',o.id,person,jsonb_build_object('resource','cloud_workspace','workspaceId',target,'change',change)||extra
    FROM public.organizations o WHERE o.id=organization;
  RETURN NULL;
END;
$$;`],
  },
  "0301_security_event_scoped_wakes.sql": {
    "security-event-wake-scope": [`CREATE OR REPLACE FUNCTION notify_security_event() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.kind='organization.data_changed' AND NEW.workspace_id IS NULL
    AND NEW.payload->>'resource'='cloud_workspace' THEN
    PERFORM pg_notify('zeros_cloud_v2_catalog', NEW.sequence::text || ':' || coalesce(NEW.org_id::text, ''));
  ELSE
    PERFORM pg_notify('zeros_security_event', NEW.sequence::text || CASE
      WHEN NEW.kind='session.revoked' AND NEW.user_id IS NOT NULL THEN ':u:' || NEW.user_id::text
      WHEN NEW.kind IN ('organization.access_revoked','organization.authorization_changed','organization.data_changed')
        AND NEW.org_id IS NOT NULL THEN ':o:' || NEW.org_id::text || coalesce(':u:' || NEW.user_id::text, '')
      ELSE '' END);
  END IF;
  RETURN NEW;
END;
$$;`, `CREATE OR REPLACE FUNCTION revoke_cloud_v2_security_access() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE revoked uuid[];
BEGIN
  IF NEW.kind = 'session.revoked' THEN
    -- Missing session identity is never authority to revoke sibling devices.
    -- The relay also reads auth_sessions for open clients and ticket admission.
    UPDATE public.cloud_v2_tokens t SET expires_at = least(t.expires_at, clock_timestamp())
      FROM public.cloud_v2_workspaces w
      WHERE t.workspace_id = w.id AND t.kind = 'connect' AND t.used_at IS NULL
        AND t.user_id = NEW.user_id AND t.provider_session_id = NEW.provider_session_id
        AND (NEW.org_id IS NULL OR w.org_id = NEW.org_id)
        AND (NEW.workspace_id IS NULL OR w.id = NEW.workspace_id);
    PERFORM pg_notify('zeros_security_event', CASE WHEN NEW.user_id IS NOT NULL
      THEN NEW.sequence::text || ':u:' || NEW.user_id::text ELSE '' END);
  ELSIF NEW.kind IN ('account.revoked', 'account.authorization_changed',
                    'organization.access_revoked', 'workspace.authorization_changed')
     AND (NEW.user_id IS NOT NULL OR NEW.org_id IS NOT NULL OR NEW.workspace_id IS NOT NULL) THEN
    WITH changed AS (
      UPDATE public.cloud_v2_workspaces w
      SET access_epoch = access_epoch + 1, worker_token_hash = NULL,
          state = CASE WHEN state IN ('creating','starting','running') THEN 'stopping' ELSE state END,
          attempts = 0, next_attempt_at = NULL, updated_at = clock_timestamp()
      WHERE state <> 'deleted' AND (w.execution_mode<>'active' OR NEW.user_id IS NULL)
        AND (NEW.user_id IS NULL OR w.creator_user_id = NEW.user_id)
        AND (NEW.org_id IS NULL OR w.org_id = NEW.org_id)
        AND (NEW.workspace_id IS NULL OR w.id = NEW.workspace_id)
      RETURNING w.id
    ) SELECT array_agg(id) INTO revoked FROM changed;
    -- Its own statement: cloud_api_token_lifetime has already deleted the API tokens of every workspace it stopped.
    UPDATE public.cloud_v2_tokens SET expires_at = least(expires_at, clock_timestamp())
      WHERE workspace_id = ANY(revoked);
    PERFORM pg_notify('zeros_security_event', CASE WHEN NEW.kind = 'organization.access_revoked' AND NEW.org_id IS NOT NULL
      THEN NEW.sequence::text || ':o:' || NEW.org_id::text || coalesce(':u:' || NEW.user_id::text, '') ELSE '' END);
  END IF;
  RETURN NEW;
END;
$$;`],
  },
  "0366_delete_unlinked_agent_credentials.sql": {
    "unlinked-login-erasure": [`CREATE FUNCTION delete_unlinked_agent_credential(unlinked uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  -- Two organizations that let it go at the same time wait for each other here, so the second one sees that it was the last.
  PERFORM 1 FROM public.cloud_agent_credentials WHERE id = unlinked FOR UPDATE;
  IF NOT FOUND OR EXISTS (SELECT 1 FROM public.cloud_agent_credential_organizations WHERE credential_id = unlinked)
    -- Chosen, but without a link: nothing here forbids that, and it is in use.
    OR EXISTS (SELECT 1 FROM public.cloud_agent_organization_connections WHERE credential_id = unlinked)
    OR EXISTS (SELECT 1 FROM public.cloud_agent_credential_versions WHERE credential_id = unlinked AND material_mode = 'dev-reference') THEN
    RETURN false;
  END IF;
  DELETE FROM public.cloud_agent_credential_versions WHERE credential_id = unlinked;
  DELETE FROM public.cloud_codex_auth_caches WHERE credential_id = unlinked;
  UPDATE public.cloud_agent_credentials SET revoked_at = now(), revision = revision + 1, updated_at = now()
    WHERE id = unlinked AND revoked_at IS NULL;
  RETURN true;
END;
$$;`],
    "privilege-tightening": ["REVOKE ALL ON FUNCTION cloud_agent_credential_link_ended() FROM PUBLIC;"],
  },
  "0313_cloud_v2_session_revoke_login_revision.sql": {
    "privilege-tightening": ["REVOKE ALL ON FUNCTION cloud_v2_session_revoked_logins() FROM PUBLIC;"],
  },
  "0306_cloud_v2_app_access_session_notices.sql": {
    "privilege-tightening": ["REVOKE ALL ON FUNCTION notify_cloud_v2_app_access_session() FROM PUBLIC;"],
  },
  "0304_cloud_v2_execution_due_hints.sql": {
    "privilege-tightening": ["REVOKE ALL ON FUNCTION notify_cloud_v2_execution_due() FROM PUBLIC;"],
  },
  "0338_cloud_v2_bot_home.sql": {
    "bot-mirror": [`CREATE OR REPLACE FUNCTION cloud_v2_first_repository_inserted() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  INSERT INTO cloud_v2_workspace_repositories (workspace_id, position, repository, branch, base_branch, base_commit, setup_status)
  SELECT id, 0, repository, branch, base_branch, base_commit, setup_status FROM inserted_workspaces
  WHERE (bot_parent @> '{"projectless":true}') IS NOT TRUE
  ON CONFLICT (workspace_id, position) DO NOTHING;
  RETURN NULL;
END $$;`, `CREATE OR REPLACE FUNCTION cloud_v2_first_repository() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.bot_parent @> '{"projectless":true}' THEN RETURN NULL; END IF;
  INSERT INTO cloud_v2_workspace_repositories (workspace_id, position, repository, branch, base_branch, base_commit, setup_status)
  VALUES (NEW.id, 0, NEW.repository, NEW.branch, NEW.base_branch, NEW.base_commit, NEW.setup_status)
  ON CONFLICT (workspace_id, position) DO UPDATE SET repository = EXCLUDED.repository, branch = EXCLUDED.branch,
    base_branch = EXCLUDED.base_branch, base_commit = EXCLUDED.base_commit, setup_status = EXCLUDED.setup_status;
  RETURN NULL;
END $$;`],
    "bot-home": [`ALTER TABLE cloud_v2_bots
  ALTER COLUMN project_id DROP NOT NULL,
  DROP CONSTRAINT cloud_v2_bots_repositories_check,
  ADD CONSTRAINT cloud_v2_bot_scope CHECK (
    jsonb_typeof(repositories)='array' AND
    ((project_id IS NULL AND repositories='[]'::jsonb)
      OR (project_id IS NOT NULL AND jsonb_array_length(repositories) BETWEEN 1 AND 10))
  ) NOT VALID;`],
  },
  "0335_cloud_v2_bot_turns.sql": {
    "bot-worker-session": [`CREATE OR REPLACE TRIGGER zz_cloud_v2_worker_session AFTER DELETE OR UPDATE ON cloud_v2_workspaces
  FOR EACH ROW EXECUTE FUNCTION notify_cloud_v2_worker_session('w', 'id', 'id', 'worker_token_hash', 'worker_boot_id', 'state',
    'execution_mode', 'access_epoch', 'login_revision', 'org_id', 'creator_user_id', 'archived_at', 'execution_transition_id',
    'bot_parent');`],
  },
  "0331_mcp_tool_loosening_keeps_turns.sql": {
    "mcp-loosening-fence": [`CREATE OR REPLACE TRIGGER execution_mcp_definition_fence AFTER UPDATE ON organization_extensions
  FOR EACH ROW WHEN (NOT mcp_update_only_loosens_tools(OLD, NEW))
  EXECUTE FUNCTION fence_cloud_execution_authority();`],
  },
  "0299_cloud_fence_before_rewrites.sql": {
    "fence-before-rewrites": [
      `CREATE OR REPLACE TRIGGER execution_workspace_fence AFTER UPDATE ON cloud_v2_workspaces
  FOR EACH ROW WHEN ((OLD.state, OLD.archived_at, OLD.access_epoch, OLD.stop_generation, OLD.worker_boot_id, OLD.worker_token_hash,
    OLD.execution_mode) IS DISTINCT FROM (NEW.state, NEW.archived_at, NEW.access_epoch, NEW.stop_generation, NEW.worker_boot_id,
    NEW.worker_token_hash, NEW.execution_mode)
    OR NEW.state NOT IN ('creating','starting','running') OR NEW.archived_at IS NOT NULL)
  EXECUTE FUNCTION fence_cloud_execution_authority();`,
      `CREATE OR REPLACE TRIGGER local_command_workspace_fence AFTER UPDATE ON cloud_v2_workspaces
  FOR EACH ROW WHEN (NEW.state NOT IN ('creating','starting','running') OR NEW.archived_at IS NOT NULL
    OR NEW.access_epoch IS DISTINCT FROM OLD.access_epoch OR NEW.stop_generation IS DISTINCT FROM OLD.stop_generation
    OR NEW.worker_boot_id IS DISTINCT FROM OLD.worker_boot_id)
  EXECUTE FUNCTION erase_local_commands();`,
      `CREATE OR REPLACE TRIGGER cloud_v2_prompts_authority AFTER UPDATE ON cloud_v2_workspaces
  FOR EACH ROW WHEN (NEW.access_epoch IS DISTINCT FROM OLD.access_epoch OR NEW.state IS DISTINCT FROM OLD.state)
  EXECUTE FUNCTION fence_cloud_v2_prompts();`,
      `CREATE OR REPLACE TRIGGER execution_user_fence AFTER UPDATE ON users
  FOR EACH ROW WHEN (OLD.auth_revision IS DISTINCT FROM NEW.auth_revision OR OLD.auth_status IS DISTINCT FROM NEW.auth_status
    OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
  EXECUTE FUNCTION fence_cloud_execution_authority();`,
      `CREATE OR REPLACE TRIGGER authority_event_revoked AFTER UPDATE ON cloud_v2_execution_contexts
  FOR EACH ROW WHEN (OLD.state = 'active' AND NEW.state = 'revoked' AND NEW.reason IN ('access_revoked','actor_changed','cancelled'))
  EXECUTE FUNCTION record_cloud_authority_event();`,
    ],
  },
  "0297_cloud_v2_account_stream_wakes.sql": {
    "privilege-tightening": ["REVOKE ALL ON FUNCTION notify_cloud_v2_account_organizations() FROM PUBLIC;"],
  },
  "0295_cloud_v2_start_failed_paths.sql": {
    "prompt-fence-start-failed-paths": [`CREATE OR REPLACE FUNCTION fence_cloud_v2_prompts() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.state = 'deleted' THEN
    DELETE FROM public.cloud_v2_prompt_chats WHERE workspace_id = NEW.id;
  ELSIF NEW.access_epoch <> OLD.access_epoch OR NEW.state = 'deleting' THEN
    UPDATE public.cloud_v2_prompt_outbox
      SET state = 'cancelled', cancel_requested = true, payload = NULL, payload_bytes = 0,
          terminal_at = clock_timestamp(), updated_at = clock_timestamp(),
          start_failed = NEW.state = 'failed' OR OLD.state = 'failed' OR (NEW.state = 'stopping'
            AND coalesce(NEW.error_code IN ('execution_first_boot_failed','activation_boot_failed','activation_timeout'), false))
      WHERE workspace_id = NEW.id AND state IN ('queued','inboxed','dispatching','accepted');
  ELSIF NEW.state = 'stopping' AND OLD.state <> 'failed' THEN
    -- Existing explicit workspace Stop also fences sends accepted before it. Only recovery and the auto-heal move a
    -- failed workspace to stopping, never a person's Stop: what was sent before, during a Stop that failed included,
    -- keeps its wake.
    -- A later send may request one wake after this stop finishes.
    UPDATE public.cloud_v2_prompt_chats c SET epoch = epoch + 1
      WHERE workspace_id = NEW.id AND EXISTS (SELECT 1 FROM public.cloud_v2_prompt_outbox p
        WHERE p.workspace_id = c.workspace_id AND p.chat_id = c.chat_id AND p.state IN ('queued','inboxed','dispatching','accepted'));
    UPDATE public.cloud_v2_prompt_outbox
      SET cancel_requested = true, wake_after_stop = false,
          state = CASE WHEN state IN ('queued','inboxed') THEN 'cancelled' ELSE state END,
          terminal_at = CASE WHEN state IN ('queued','inboxed') THEN clock_timestamp() ELSE terminal_at END,
          updated_at = clock_timestamp()
      WHERE workspace_id = NEW.id AND state IN ('queued','inboxed','dispatching','accepted');
  END IF;
  PERFORM pg_notify('zeros_cloud_v2_prompts', NEW.id::text);
  RETURN NEW;
END;
$$;`],
  },
  "0293_sign_in_verdict_hints.sql": {
    "privilege-tightening": ["REVOKE ALL ON FUNCTION notify_sign_in_verdict() FROM PUBLIC;"],
  },
  "0290_cloud_v2_chat_live.sql": {
    "privilege-tightening": ["REVOKE ALL ON FUNCTION refresh_cloud_v2_chat_live() FROM PUBLIC;"],
    "prompt-fence-start-failed": [`CREATE OR REPLACE FUNCTION fence_cloud_v2_prompts() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.state = 'deleted' THEN
    DELETE FROM public.cloud_v2_prompt_chats WHERE workspace_id = NEW.id;
  ELSIF NEW.access_epoch <> OLD.access_epoch OR NEW.state = 'deleting' THEN
    UPDATE public.cloud_v2_prompt_outbox
      SET state = 'cancelled', cancel_requested = true, payload = NULL, payload_bytes = 0,
          terminal_at = clock_timestamp(), updated_at = clock_timestamp(), start_failed = NEW.state = 'failed'
      WHERE workspace_id = NEW.id AND state IN ('queued','inboxed','dispatching','accepted');
  ELSIF NEW.state = 'stopping' AND OLD.state <> 'failed' THEN
    -- Existing explicit workspace Stop also fences sends accepted before it. Only recovery and the auto-heal move a
    -- failed workspace to stopping, never a person's Stop: what was sent before, during a Stop that failed included,
    -- keeps its wake.
    -- A later send may request one wake after this stop finishes.
    UPDATE public.cloud_v2_prompt_chats c SET epoch = epoch + 1
      WHERE workspace_id = NEW.id AND EXISTS (SELECT 1 FROM public.cloud_v2_prompt_outbox p
        WHERE p.workspace_id = c.workspace_id AND p.chat_id = c.chat_id AND p.state IN ('queued','inboxed','dispatching','accepted'));
    UPDATE public.cloud_v2_prompt_outbox
      SET cancel_requested = true, wake_after_stop = false,
          state = CASE WHEN state IN ('queued','inboxed') THEN 'cancelled' ELSE state END,
          terminal_at = CASE WHEN state IN ('queued','inboxed') THEN clock_timestamp() ELSE terminal_at END,
          updated_at = clock_timestamp()
      WHERE workspace_id = NEW.id AND state IN ('queued','inboxed','dispatching','accepted');
  END IF;
  PERFORM pg_notify('zeros_cloud_v2_prompts', NEW.id::text);
  RETURN NEW;
END;
$$;`],
  },
  "0288_project_catalog_hints.sql": {
    "privilege-tightening": ["REVOKE ALL ON FUNCTION notify_cloud_project_catalog_change() FROM PUBLIC;"],
  },
  "0286_security_stream_scoped_wakes.sql": {
    "catalog-notification-scope": [`CREATE OR REPLACE FUNCTION notify_security_event() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.kind='organization.data_changed' AND NEW.workspace_id IS NULL
    AND NEW.payload->>'resource'='cloud_workspace' THEN
    PERFORM pg_notify('zeros_cloud_v2_catalog', NEW.sequence::text || ':' || coalesce(NEW.org_id::text, ''));
  ELSE
    PERFORM pg_notify('zeros_security_event', NEW.sequence::text);
  END IF;
  RETURN NEW;
END;
$$;`],
    "privilege-tightening": ["REVOKE ALL ON FUNCTION notify_security_stream_scope() FROM PUBLIC;"],
  },
  "0285_cloud_v2_history_notices.sql": {
    "history-notice": [`CREATE OR REPLACE FUNCTION advance_cloud_history_cache(target_workspace uuid,target_chat text,reset_index boolean,inserted_ord bigint)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE current_revision bigint; current_txid bigint := txid_current(); cached public.cloud_v2_history_cache%ROWTYPE;
  previous_system text := current_setting('app.system',true); previous_protocol text := current_setting('app.cloud_execution_protocol',true);
BEGIN
  PERFORM set_config('app.system','on',true),set_config('app.cloud_execution_protocol','1',true);
  SELECT * INTO cached FROM public.cloud_v2_history_cache WHERE workspace_id=target_workspace AND chat_id=target_chat;
  IF cached.last_txid=current_txid AND (inserted_ord IS NULL OR inserted_ord<=cached.last_ord)
    AND (cached.resync_revision=cached.revision OR (NOT reset_index AND (inserted_ord IS NULL OR inserted_ord>cached.base_ord))) THEN
    PERFORM set_config('app.system',coalesce(previous_system,''),true),set_config('app.cloud_execution_protocol',coalesce(previous_protocol,''),true);
    RETURN cached.revision;
  END IF;
  INSERT INTO public.cloud_v2_history_cache(workspace_id,chat_id,revision,resync_revision,last_txid,last_ord,base_ord)
    SELECT target_workspace,target_chat,1,1,current_txid,coalesce(m.ord,0),coalesce(m.ord,0)
    FROM public.cloud_v2_workspaces w LEFT JOIN LATERAL (
      SELECT ord FROM public.cloud_v2_messages WHERE workspace_id=w.id AND chat_id=target_chat ORDER BY ord DESC LIMIT 1) m ON true
    WHERE w.id=target_workspace
    ON CONFLICT (workspace_id,chat_id) DO UPDATE SET
      revision=cloud_v2_history_cache.revision+(cloud_v2_history_cache.last_txid<>current_txid)::integer,
      resync_revision=CASE WHEN reset_index OR inserted_ord<=CASE WHEN cloud_v2_history_cache.last_txid=current_txid
          THEN cloud_v2_history_cache.base_ord ELSE cloud_v2_history_cache.last_ord END
        THEN cloud_v2_history_cache.revision+(cloud_v2_history_cache.last_txid<>current_txid)::integer
        ELSE cloud_v2_history_cache.resync_revision END,
      base_ord=CASE WHEN cloud_v2_history_cache.last_txid=current_txid THEN cloud_v2_history_cache.base_ord ELSE cloud_v2_history_cache.last_ord END,
      last_txid=current_txid,last_ord=greatest(cloud_v2_history_cache.last_ord,EXCLUDED.last_ord)
    RETURNING revision INTO current_revision;
  -- account-stream-v1: once per chat per transaction, at the advance that
  -- created the row or first moved its revision. NULL means the workspace row
  -- is gone (a cascade), which announces nothing. A rollback discards it.
  IF current_revision IS NOT NULL AND cached.last_txid IS DISTINCT FROM current_txid THEN
    PERFORM pg_notify('zeros_cloud_v2_history',json_build_object('workspaceId',target_workspace,'chatId',target_chat,
      'revision',current_revision)::text);
  END IF;
  PERFORM set_config('app.system',coalesce(previous_system,''),true),set_config('app.cloud_execution_protocol',coalesce(previous_protocol,''),true);
  RETURN current_revision;
END;
$$;`],
  },
  "0284_cloud_v2_prompt_receipts.sql": {
    "privilege-tightening": ["REVOKE ALL ON FUNCTION notify_cloud_v2_prompt_receipt() FROM PUBLIC;"],
  },
  "0309_cloud_codex_keeper_runtime_versions.sql": {
    "widen-check": [`ALTER TABLE cloud_codex_auth_caches
  DROP CONSTRAINT cloud_codex_auth_caches_runtime_version_check,
  ADD CONSTRAINT cloud_codex_auth_caches_runtime_version_check CHECK (
    runtime_version ~ '^(0|[1-9][0-9]{0,5})\\.(0|[1-9][0-9]{0,5})\\.(0|[1-9][0-9]{0,5})$'
  );`],
  },
  "0280_cloud_v2_preview_shared_base_names.sql": {
    "widen-check": [`ALTER TABLE cloud_v2_shared_bases
  DROP CONSTRAINT cloud_v2_shared_bases_name_check,
  ADD CONSTRAINT cloud_v2_shared_bases_name_check CHECK (
    name ~ '^zeros-(alpha|production|development|local-[a-f0-9]{24}|dev-[a-z0-9]{8}-[0-9a-f]{12})-base-[0-9a-f]{12}(-r[1-9][0-9]{0,2})?$'
  );`],
  },
  "0273_cloud_v2_running_at.sql": {
    "prompt-fence-reentry": [`CREATE OR REPLACE FUNCTION fence_cloud_v2_prompts() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.state = 'deleted' THEN
    DELETE FROM public.cloud_v2_prompt_chats WHERE workspace_id = NEW.id;
  ELSIF NEW.access_epoch <> OLD.access_epoch OR NEW.state = 'deleting' THEN
    UPDATE public.cloud_v2_prompt_outbox
      SET state = 'cancelled', cancel_requested = true, payload = NULL, payload_bytes = 0,
          terminal_at = clock_timestamp(), updated_at = clock_timestamp()
      WHERE workspace_id = NEW.id AND state IN ('queued','inboxed','dispatching','accepted');
  ELSIF NEW.state = 'stopping' AND OLD.state <> 'failed' THEN
    -- Existing explicit workspace Stop also fences sends accepted before it. Only recovery and the auto-heal move a
    -- failed workspace to stopping, never a person's Stop: what was sent before, during a Stop that failed included,
    -- keeps its wake.
    -- A later send may request one wake after this stop finishes.
    UPDATE public.cloud_v2_prompt_chats c SET epoch = epoch + 1
      WHERE workspace_id = NEW.id AND EXISTS (SELECT 1 FROM public.cloud_v2_prompt_outbox p
        WHERE p.workspace_id = c.workspace_id AND p.chat_id = c.chat_id AND p.state IN ('queued','inboxed','dispatching','accepted'));
    UPDATE public.cloud_v2_prompt_outbox
      SET cancel_requested = true, wake_after_stop = false,
          state = CASE WHEN state IN ('queued','inboxed') THEN 'cancelled' ELSE state END,
          terminal_at = CASE WHEN state IN ('queued','inboxed') THEN clock_timestamp() ELSE terminal_at END,
          updated_at = clock_timestamp()
      WHERE workspace_id = NEW.id AND state IN ('queued','inboxed','dispatching','accepted');
  END IF;
  PERFORM pg_notify('zeros_cloud_v2_prompts', NEW.id::text);
  RETURN NEW;
END;
$$;`],
  },
  "0270_cloud_v2_security_revoke_tokens.sql": {
    "security-revoke-tokens": [`CREATE OR REPLACE FUNCTION revoke_cloud_v2_security_access() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE revoked uuid[];
BEGIN
  IF NEW.kind = 'session.revoked' THEN
    -- Missing session identity is never authority to revoke sibling devices.
    -- The relay also reads auth_sessions for open clients and ticket admission.
    UPDATE public.cloud_v2_tokens t SET expires_at = least(t.expires_at, clock_timestamp())
      FROM public.cloud_v2_workspaces w
      WHERE t.workspace_id = w.id AND t.kind = 'connect' AND t.used_at IS NULL
        AND t.user_id = NEW.user_id AND t.provider_session_id = NEW.provider_session_id
        AND (NEW.org_id IS NULL OR w.org_id = NEW.org_id)
        AND (NEW.workspace_id IS NULL OR w.id = NEW.workspace_id);
    PERFORM pg_notify('zeros_security_event', '');
  ELSIF NEW.kind IN ('account.revoked', 'account.authorization_changed',
                    'organization.access_revoked', 'workspace.authorization_changed')
     AND (NEW.user_id IS NOT NULL OR NEW.org_id IS NOT NULL OR NEW.workspace_id IS NOT NULL) THEN
    WITH changed AS (
      UPDATE public.cloud_v2_workspaces w
      SET access_epoch = access_epoch + 1, worker_token_hash = NULL,
          state = CASE WHEN state IN ('creating','starting','running') THEN 'stopping' ELSE state END,
          attempts = 0, next_attempt_at = NULL, updated_at = clock_timestamp()
      WHERE state <> 'deleted' AND (w.execution_mode<>'active' OR NEW.user_id IS NULL)
        AND (NEW.user_id IS NULL OR w.creator_user_id = NEW.user_id)
        AND (NEW.org_id IS NULL OR w.org_id = NEW.org_id)
        AND (NEW.workspace_id IS NULL OR w.id = NEW.workspace_id)
      RETURNING w.id
    ) SELECT array_agg(id) INTO revoked FROM changed;
    -- Its own statement: cloud_api_token_lifetime has already deleted the API tokens of every workspace it stopped.
    UPDATE public.cloud_v2_tokens SET expires_at = least(expires_at, clock_timestamp())
      WHERE workspace_id = ANY(revoked);
    PERFORM pg_notify('zeros_security_event', '');
  END IF;
  RETURN NEW;
END;
$$;`],
  },
  "0266_cloud_v2_disconnect_record.sql": {
    "disconnect-record": [`CREATE OR REPLACE FUNCTION cloud_v2_retire_disconnected_copies() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE previous_system text := current_setting('app.system',true);
BEGIN
  PERFORM set_config('app.system','on',true);
  BEGIN
    INSERT INTO public.cloud_v2_disconnected_projects (project_id)
      SELECT DISTINCT r.project_id FROM public.cloud_project_repositories r WHERE r.connection = OLD.id
      ON CONFLICT (project_id) DO NOTHING;
  EXCEPTION WHEN OTHERS THEN NULL; -- Never fails the removal.
  END;
  BEGIN
    UPDATE public.cloud_v2_ready_copies SET state = CASE WHEN state = 'building' THEN 'failed' ELSE 'retired' END,
        failure_reason = CASE WHEN state = 'building' THEN 'connection_removed' ELSE failure_reason END, updated_at = clock_timestamp()
      WHERE id IN (SELECT c.id FROM public.cloud_v2_ready_copies c
        WHERE c.state IN ('building', 'ready') AND EXISTS (SELECT 1 FROM public.cloud_project_repositories r
          WHERE r.project_id = c.project_id AND r.connection = OLD.id)
        ORDER BY c.id FOR UPDATE SKIP LOCKED);
  EXCEPTION WHEN OTHERS THEN NULL; -- Never fails the removal: the recorded projects' copies are retired by the lifecycle.
  END;
  PERFORM set_config('app.system',coalesce(previous_system,''),true);
  RETURN OLD;
END;
$$;`],
  },
  "0265_cloud_v2_retention_removal.sql": {
    "privilege-tightening": ["REVOKE ALL ON FUNCTION cloud_v2_retire_disconnected_copies() FROM PUBLIC;"],
    "departed-private-projects": [`CREATE OR REPLACE FUNCTION cloud_v2_archive_departed_private() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE previous_system text := current_setting('app.system',true);
BEGIN
  PERFORM set_config('app.system','on',true);
  BEGIN
    UPDATE public.cloud_v2_workspaces w SET archived_at = clock_timestamp(), archive_reason = 'member_left', keep_set_at = NULL, keep_set_by = NULL
      WHERE w.id IN (SELECT c.id FROM public.cloud_v2_workspaces c
        WHERE c.org_id = OLD.org_id AND c.private_owner_user_id = OLD.user_id AND c.state NOT IN ('deleting', 'deleted')
          AND c.archived_at IS NULL
        FOR UPDATE SKIP LOCKED);
    DELETE FROM public.cloud_v2_ready_copy_secrets s
      WHERE s.project_id IN (SELECT q.project_id FROM public.cloud_v2_ready_copy_secrets q JOIN public.cloud_projects p ON p.id = q.project_id
        WHERE p.org_id = OLD.org_id AND p.level = 'personal' AND p.owner_user_id = OLD.user_id
        FOR UPDATE OF q SKIP LOCKED);
    UPDATE public.cloud_projects p SET owner_left_at = coalesce(p.owner_left_at, clock_timestamp())
      WHERE p.id IN (SELECT q.id FROM public.cloud_projects q
        WHERE q.org_id = OLD.org_id AND q.level = 'personal' AND q.owner_user_id = OLD.user_id
        FOR UPDATE SKIP LOCKED);
  EXCEPTION WHEN OTHERS THEN NULL; -- Never fails the removal: the lifecycle's sweep does what this skipped.
  END;
  PERFORM set_config('app.system',coalesce(previous_system,''),true);
  RETURN NULL;
END;
$$;`],
    "returning-private-projects": [`CREATE OR REPLACE FUNCTION cloud_v2_restore_returning_private() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE previous_system text := current_setting('app.system',true);
  previous_ownership text := current_setting('app.cloud_team_ownership',true);
BEGIN
  PERFORM set_config('app.system','on',true);
  PERFORM set_config('app.cloud_team_ownership','1',true);
  BEGIN
    UPDATE public.cloud_v2_workspaces w SET creator_user_id = NEW.user_id
      WHERE w.id IN (SELECT c.id FROM public.cloud_v2_workspaces c
        WHERE c.org_id = NEW.org_id AND c.private_owner_user_id = NEW.user_id AND c.creator_user_id IS NULL
          AND c.creator_absent_reason = 'left' AND c.state NOT IN ('deleting', 'deleted')
          AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = NEW.user_id AND u.auth_status = 'active' AND u.deleted_at IS NULL)
          AND NOT public.organization_member_on_hold(NEW.org_id, NEW.user_id, 10, 5)
        FOR UPDATE SKIP LOCKED);
    UPDATE public.cloud_projects p SET owner_left_at = NULL, retention_started_at = NULL
      WHERE p.id IN (SELECT q.id FROM public.cloud_projects q
        WHERE q.org_id = NEW.org_id AND q.level = 'personal' AND q.owner_user_id = NEW.user_id AND q.owner_left_at IS NOT NULL
        FOR UPDATE SKIP LOCKED);
  EXCEPTION WHEN OTHERS THEN NULL; -- Never fails the membership: the lifecycle's sweep does what this skipped.
  END;
  PERFORM set_config('app.cloud_team_ownership',coalesce(previous_ownership,''),true);
  PERFORM set_config('app.system',coalesce(previous_system,''),true);
  RETURN NULL;
END;
$$;`],
  },
  "0263_cloud_v2_retention_archive.sql": {
    "privilege-tightening": [
      "REVOKE ALL ON FUNCTION cloud_v2_archive_departed_private() FROM PUBLIC;",
      "REVOKE ALL ON FUNCTION cloud_v2_restore_returning_private() FROM PUBLIC;",
    ],
  },
  "0262_cloud_organization_enabled.sql": {},
  "0254_cloud_turn_survives_sender.sql": {},
  "0253_cloud_authority_heads.sql": {
    "privilege-tightening": [
      "REVOKE ALL ON FUNCTION record_cloud_authority_event() FROM PUBLIC;",
      "REVOKE ALL ON FUNCTION recheck_cloud_authority_context() FROM PUBLIC;",
      "REVOKE ALL ON FUNCTION recheck_cloud_authority_heads() FROM PUBLIC;",
    ],
  },
  "0252_cloud_chat_cache.sql": {
    "privilege-tightening": [
      "REVOKE ALL ON cloud_v2_history_cache, cloud_v2_history_changes, cloud_v2_prompt_cache FROM PUBLIC, zeros_app;",
      "REVOKE ALL ON FUNCTION advance_cloud_history_cache(uuid,text,boolean,bigint) FROM PUBLIC;",
      "REVOKE ALL ON FUNCTION track_cloud_message_cache() FROM PUBLIC;",
      "REVOKE ALL ON FUNCTION track_cloud_message_count() FROM PUBLIC;",
      "REVOKE ALL ON FUNCTION track_cloud_chat_cache() FROM PUBLIC;",
      "REVOKE ALL ON FUNCTION track_cloud_prompt_cache() FROM PUBLIC;",
    ],
  },
  "0251_cloud_history_digests.sql": {
    "privilege-tightening": [
      "REVOKE ALL ON FUNCTION invalidate_cloud_chat_history_digest() FROM PUBLIC;",
      "REVOKE ALL ON FUNCTION invalidate_cloud_message_history_digest() FROM PUBLIC;",
      "REVOKE ALL ON FUNCTION invalidate_changed_cloud_message_history_digest() FROM PUBLIC;",
    ],
  },
  "0250_cloud_workspace_recovery.sql": {},
  "0249_organization_seat_state.sql": {},
  "0248_cloud_push_signals.sql": {},
  "0247_cloud_membership_access.sql": {},
  "0246_cloud_team_ownership.sql": {},
  "0245_cloud_execution_payer.sql": {},
  "0243_cloud_execution_person_authority.sql": {},
  "0242_cloud_bootstrap_material.sql": {
    "privilege-tightening": ["REVOKE ALL ON FUNCTION capture_cloud_bootstrap_material() FROM PUBLIC;"],
  },
  "0240_cloud_execution_activation.sql": {},
  "0239_cloud_execution_contexts.sql": {},
  "0237_cloud_sync_wanted.sql": {
    "privilege-tightening": ["REVOKE ALL ON FUNCTION clear_connected_mac_sync_wanted() FROM PUBLIC;"],
  },
  "0236_cloud_team_sharing.sql": {
    "privilege-tightening": [
      "REVOKE ALL ON FUNCTION cloud_v2_original_creator() FROM PUBLIC;",
      "REVOKE ALL ON FUNCTION notify_cloud_v2_team_rows() FROM PUBLIC;",
    ],
  },
  "0233_cloud_notify_user.sql": {
    "privilege-tightening": ["REVOKE ALL ON FUNCTION erase_cloud_v2_notifications() FROM PUBLIC;"],
    "notification-erasure": [`CREATE FUNCTION erase_cloud_v2_notifications() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  DELETE FROM public.cloud_v2_notifications WHERE workspace_id=NEW.workspace_id AND chat_id=NEW.chat_id;
  RETURN NEW;
END;
$$;`],
  },
  "0232_cloud_agent_cost.sql": {
    "privilege-tightening": [
      "REVOKE ALL ON FUNCTION cloud_v2_message_agent_cost() FROM PUBLIC;",
      "REVOKE ALL ON FUNCTION cloud_v2_adjust_agent_cost() FROM PUBLIC;",
    ],
  },
  "0230_cloud_local_commands.sql": {
    "privilege-tightening": [
      "REVOKE ALL ON FUNCTION notify_local_command_request() FROM PUBLIC;",
      "REVOKE ALL ON FUNCTION notify_connected_mac() FROM PUBLIC;",
      "REVOKE ALL ON FUNCTION fence_local_command_sender() FROM PUBLIC;",
      "REVOKE ALL ON FUNCTION erase_local_commands() FROM PUBLIC;",
      "REVOKE ALL ON FUNCTION fence_local_command_device() FROM PUBLIC;",
      "REVOKE ALL ON FUNCTION revoke_local_command_session() FROM PUBLIC;",
      "REVOKE ALL ON FUNCTION change_local_command_setting() FROM PUBLIC;",
    ],
    "local-command-erasure": [`CREATE FUNCTION erase_local_commands() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME IN ('cloud_v2_prompt_chats','cloud_v2_chats') THEN
    DELETE FROM public.local_command_requests WHERE workspace_id=OLD.workspace_id AND chat_id=OLD.chat_id;
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF NEW.state='deleted' THEN
    DELETE FROM public.local_command_requests WHERE workspace_id=NEW.id;
    DELETE FROM public.cloud_v2_connected_macs WHERE workspace_id=NEW.id;
  ELSE
    UPDATE public.local_command_requests SET phase='terminal',outcome='cancelled',terminal_at=clock_timestamp(),updated_at=clock_timestamp(),
      reserved_output_bytes=0,result_summary=jsonb_strip_nulls(jsonb_build_object('outcome','cancelled','mac',target_name))
      WHERE workspace_id=NEW.id AND phase IN ('pending','claimed');
  END IF;
  RETURN NEW;
END;
$$;`],
  },
  "0226_cloud_api.sql": {
    "widen-check": ["ALTER TABLE cloud_v2_tokens DROP CONSTRAINT cloud_v2_tokens_kind_check;"],
    "credential-erasure": [`CREATE FUNCTION fence_cloud_api_tokens() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.state NOT IN ('creating','starting','running') OR NEW.archived_at IS NOT NULL
    OR NEW.stop_generation IS DISTINCT FROM OLD.stop_generation THEN
    DELETE FROM public.cloud_v2_tokens WHERE workspace_id = NEW.id AND kind = 'api';
  END IF;
  RETURN NEW;
END;
$$;`],
    "privilege-tightening": ["REVOKE ALL ON FUNCTION fence_cloud_api_tokens() FROM PUBLIC;"],
  },
  "0224_cloud_v2_pending_create_source.sql": {
    "pending-source-scope": [`CREATE OR REPLACE FUNCTION cloud_v2_preserve_source_scope() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  IF OLD.source_repositories IS DISTINCT FROM NEW.source_repositories AND NOT (
      OLD.source_repositories IS NULL AND coalesce(cardinality(NEW.source_repositories), 0) > 0
      AND OLD.source_pending AND NOT NEW.source_pending
      AND OLD.state = 'creating' AND NEW.state = 'creating'
      AND OLD.boat_sandbox_id IS NULL AND NEW.boat_sandbox_id IS NULL) THEN
    RAISE EXCEPTION 'workspace source scope is immutable';
  END IF;
  RETURN NEW;
END;
$$;`],
    "privilege-tightening": ["REVOKE ALL ON FUNCTION cloud_v2_preserve_source_pending() FROM PUBLIC;"],
  },
  "0223_cloud_computer_source_snapshots.sql": {
    "widen-check": ["ALTER TABLE cloud_v2_computer_builds DROP CONSTRAINT cloud_v2_computer_builds_source_policy_version_check;"],
  },
  "0221_cloud_computer_build_recovery.sql": {
    "new-table-privileges": [
      "REVOKE ALL ON cloud_runtime_build_drain FROM PUBLIC, zeros_app;",
      "REVOKE ALL ON cloud_runtime_build_drain_runs FROM PUBLIC, zeros_app;",
    ],
    "privilege-tightening": [
      "REVOKE ALL ON FUNCTION cloud_runtime_build_claim_allowed() FROM PUBLIC;",
      "REVOKE ALL ON FUNCTION cloud_guard_computer_build_claim() FROM PUBLIC;",
      "REVOKE ALL ON FUNCTION cloud_guard_runtime_handoff_drain() FROM PUBLIC;",
    ],
  },
  "0213_mcp_repository_identities.sql": {},
  "0206_github_authorization_generations.sql": {
    "grant-generation-fingerprint": [`CREATE OR REPLACE FUNCTION cloud_github_actor_fingerprint(target_org_id uuid,target_user_id uuid)
RETURNS text LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT encode(digest(jsonb_build_array(account.id,account.auth_revision,organization.id,organization.authorization_revision,
    member.authorization_revision,member.created_at,github_auth.github_user_id,github_auth.grant_generation)::text,'sha256'),'hex')
  FROM organization_members member JOIN users account ON account.id=member.user_id
  JOIN organizations organization ON organization.id=member.org_id
  JOIN github_authorizations github_auth ON github_auth.owner_user_id=member.user_id AND github_auth.app_variant='github.com'
  WHERE member.org_id=target_org_id AND member.user_id=target_user_id
    AND account.auth_status='active' AND account.deleted_at IS NULL AND organization.deleted_at IS NULL AND NOT organization.is_personal AND app_is_system()
$$;`],
  },
  "0207_cloud_source_boundaries.sql": {
    "privilege-tightening": ["REVOKE ALL ON FUNCTION cloud_v2_preserve_source_scope() FROM PUBLIC;"],
  },
  "0212_cloud_computer_source_provenance.sql": {
    "privilege-tightening": ["REVOKE ALL ON FUNCTION cloud_v2_preserve_computer_sources() FROM PUBLIC;"],
  },
  "0136_cloud_runtime_transfers.sql": {
    "widen-check": [3, 4, 5].map(n =>
      `ALTER TABLE cloud_workspace_generation_transitions DROP CONSTRAINT cloud_workspace_generation_transitions_check${n};`),
    "nullable-enrollment": ["setup_run_id", "setup_execution_fence", "registration_grant_id"].map(column =>
      `ALTER TABLE cloud_workspace_engine_instances ALTER COLUMN ${column} DROP NOT NULL;`),
    "enrollment-trigger": ["cloud_engine_runtime_binding", "cloud_engine_current_setup_fence"].map(trigger =>
      `DROP TRIGGER ${trigger} ON cloud_workspace_engine_instances;`),
  },
  // 0004's default privileges grant zeros_app writes on every new table.
  "0152_cloud_capability_keys.sql": {
    "new-table-privileges": [
      "REVOKE ALL ON cloud_capability_signing_keys FROM PUBLIC, zeros_app;",
      "REVOKE ALL ON cloud_capability_key_changes FROM PUBLIC, zeros_app;",
      "REVOKE ALL ON cloud_capability_member_epochs FROM PUBLIC, zeros_app;",
      "REVOKE ALL ON cloud_capability_access_losses FROM PUBLIC, zeros_app;",
    ],
    // PUBLIC's default EXECUTE on functions created in the same migration.
    "privilege-tightening": [
      "preserve_cloud_capability_key()",
      "bump_cloud_capability_member_epoch(uuid, uuid)",
      "bump_cloud_capability_org_epochs(uuid)",
      "bump_cloud_capability_user_epochs(uuid)",
      "record_cloud_capability_access_loss(uuid, uuid, uuid)",
      "bump_cloud_capability_member_epoch_trigger()",
      "bump_cloud_capability_writer_slot_epoch()",
      "bump_cloud_capability_user_epochs_trigger()",
      "bump_cloud_capability_org_epochs_trigger()",
      "bump_cloud_capability_invitation_epoch()",
      "reject_cloud_capability_key_change_mutation()",
    ].map(signature => `REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;`),
    // A guard that rejects TRUNCATE cannot truncate.
    "truncate-guard": [`CREATE TRIGGER cloud_capability_key_changes_no_truncate
  BEFORE TRUNCATE ON cloud_capability_key_changes FOR EACH STATEMENT
  EXECUTE FUNCTION reject_cloud_capability_key_change_mutation();`],
  },
  "0151_cloud_authority_cache_invalidation.sql": {
    // PUBLIC's default EXECUTE on functions created in the same migration.
    "privilege-tightening": [
      "cloud_workspace_engine_authority_snapshot(uuid, uuid, integer, uuid, boolean)",
      "notify_cloud_authority_cache()",
    ].map(signature => `REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;`),
  },
  "0145_cloud_computer_named_snapshots.sql": {},
  "0146_cloud_provider_snapshot_recovery.sql": {},
  "0158_cloud_drift_inventory_pacing.sql": {},
  "0159_cloud_generation_authority_check.sql": {
    // PUBLIC's default EXECUTE on the function created in the same migration.
    "privilege-tightening": [
      "REVOKE ALL ON FUNCTION enqueue_cloud_workspace_generation_authority_check() FROM PUBLIC;",
    ],
  },
  "0155_cloud_capability_epoch_events.sql": {
    // PUBLIC's default EXECUTE on functions created in the same migration.
    "privilege-tightening": [
      "record_cloud_capability_epoch_event(uuid, uuid, jsonb)",
      "record_cloud_capability_epoch_event_trigger()",
    ].map(signature => `REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;`),
  },
  "0160_cloud_compute_lease_recheck.sql": {
    // PUBLIC's default EXECUTE on the function created in the same migration.
    "privilege-tightening": [
      "REVOKE ALL ON FUNCTION recheck_cloud_workspace_compute_leases() FROM PUBLIC;",
    ],
  },
  "0165_cloud_capability_actor_sessions.sql": {
    "nullable-enrollment": ["ALTER TABLE cloud_workspace_actor_sessions ALTER COLUMN token_hash DROP NOT NULL;"],
    "widen-check": ["ALTER TABLE cloud_workspace_actor_sessions DROP CONSTRAINT cloud_actor_source_session_required;"],
    "privilege-tightening": [
      "preserve_cloud_capability_actor_session()",
      "cloud_capability_actor_signing_keys_live(text[])",
      "cloud_workspace_actor_session_source_live(cloud_workspace_actor_sessions, text, boolean, boolean)",
    ].map(signature => `REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;`),
  },
  "0162_cloud_workspace_mandatory_drains.sql": {
    // PUBLIC's default EXECUTE on functions created in the same migration.
    "privilege-tightening": [
      "cloud_workspace_drain_is_mandatory(uuid)",
      "cloud_workspace_preserve_capture_deadline()",
      "cloud_workspace_preserve_mandatory_drain()",
      "cloud_workspace_preserve_mandatory_wake()",
      "cloud_workspace_require_retired_wake_source()",
    ].map(signature => `REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;`),
  },
  "0166_cloud_accepted_work.sql": {
    // PUBLIC's default EXECUTE on the new system-only key fence.
    "privilege-tightening": [
      "REVOKE ALL ON FUNCTION cloud_accepted_work_key_live(text) FROM PUBLIC;",
    ],
  },
  "0169_cloud_compute_observation_rechecks.sql": {
    // This runtime trigger purges only new scheduling data at the existing
    // workspace erasure boundary. It neither deletes during expansion nor
    // changes retention of any pre-existing table.
    "new-scheduling-purge": [`CREATE FUNCTION purge_cloud_compute_rechecks() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  DELETE FROM cloud_workspace_compute_rechecks WHERE workspace_id=NEW.id AND org_id=NEW.org_id;
  RETURN NEW;
END $$;`],
  },
  "0171_cloud_final_save_recovery.sql": {
    // These constraints are replaced immediately with the legacy states plus
    // finite successor attempts. Neither statement removes an authority fence.
    "widen-check": [
      "ALTER TABLE workspace_checkpoint_requests DROP CONSTRAINT workspace_checkpoint_requests_state_check;",
      "ALTER TABLE workspace_checkpoint_requests DROP CONSTRAINT workspace_checkpoint_requests_check1;",
    ],
    "privilege-tightening": [
      "ensure_cloud_final_save_recovery(uuid)",
      "cloud_final_save_admitted()",
      "cloud_final_save_request_link()",
      "cloud_final_save_attempt_immutable()",
      "cloud_final_save_proven(uuid)",
      "cloud_final_save_adopt_proof(uuid)",
      "cloud_final_save_committed()",
      "cloud_final_save_require_dispatch()",
      "cloud_final_save_preserve_lifecycle()",
      "cloud_final_save_preserve_transition()",
      "cloud_final_save_preserve_candidate()",
      "cloud_final_save_source_immutable()",
      "cloud_final_save_attempt_settled()",
      "cloud_final_save_jobs()",
      "cloud_final_save_dispatch_claimed()",
      "cloud_final_save_hold_source()",
      "cloud_final_save_failure_audit()",
      "cloud_final_save_deletion_claimable(uuid,uuid)",
      "cloud_final_save_protect_erasure()",
      "cloud_final_save_request_erasure()",
      "cloud_final_save_request_erased()",
      "cloud_accepted_lifecycle_scope()",
      "cloud_restart_prerequisite_scope()",
      "cloud_restart_ready(uuid)",
      "cloud_workspace_accepted_lifecycle(uuid,uuid)",
      "cloud_accepted_lifecycle_changed()",
    ].map(signature => `REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;`),
  },
  "0172_cloud_owner_checkpoint_recovery.sql": {
    "widen-check": ["ALTER TABLE cloud_workspace_final_save_recoveries DROP CONSTRAINT cloud_workspace_final_save_recoveries_state_check;"],
    "new-table-privileges": ["REVOKE ALL ON cloud_workspace_owner_discard_receipts FROM PUBLIC,zeros_app;"],
    "truncate-guard": [`CREATE TRIGGER cloud_owner_discard_no_truncate BEFORE TRUNCATE ON cloud_workspace_owner_discard_receipts
  FOR EACH STATEMENT EXECUTE FUNCTION guard_cloud_owner_discard_receipt();`],
    "privilege-tightening": [`REVOKE ALL ON FUNCTION guard_cloud_owner_discard_receipt(),require_cloud_owner_discard_transition(),cloud_owner_discard_retire_intent(),
  cloud_owner_discard_hold_capture(),cloud_owner_discard_skip_lost_cleanup(),cloud_final_save_owner_discarded(uuid) FROM PUBLIC;`],
  },
  "0173_cloud_owner_recovery_safety_stop.sql": {
    "privilege-tightening": [`REVOKE ALL ON FUNCTION cloud_owner_discard_recovery_digest(uuid),
  cloud_owner_discard_safety_stop_matches(uuid,uuid,integer,uuid,uuid,uuid,uuid,bytea) FROM PUBLIC;`],
  },
  "0175_cloud_unstarted_candidate_cleanup.sql": {
    "widen-check": ["ALTER TABLE cloud_workspace_final_save_recoveries DROP CONSTRAINT cloud_workspace_final_save_recoveries_state_check;"],
    "new-table-privileges": ["REVOKE UPDATE,DELETE,TRUNCATE ON cloud_workspace_unstarted_candidate_cleanup FROM PUBLIC,zeros_app;"],
    "truncate-guard": [`CREATE TRIGGER cloud_unstarted_candidate_no_truncate BEFORE TRUNCATE ON cloud_workspace_unstarted_candidate_cleanup
  FOR EACH STATEMENT EXECUTE FUNCTION guard_cloud_unstarted_candidate_receipt();`],
    "privilege-tightening": [`REVOKE ALL ON FUNCTION cloud_unstarted_candidate_source(uuid),cloud_unstarted_candidate_current(uuid),guard_cloud_unstarted_candidate_receipt(),
  cloud_unstarted_candidate_hold_capture(),adopt_cloud_unstarted_candidate_cleanup(uuid),cloud_unstarted_candidate_hold_source(),
  cloud_final_save_dispatchable(uuid),require_cloud_unstarted_candidate_retirement() FROM PUBLIC;`],
  },
  "0179_cloud_initial_delete_capture.sql": {
    "initial-delete-capture-privileges": ["REVOKE ALL ON cloud_workspace_initial_delete_captures FROM PUBLIC,zeros_app;"],
    "truncate-guard": [`CREATE TRIGGER cloud_initial_delete_capture_no_truncate BEFORE TRUNCATE ON cloud_workspace_initial_delete_captures
  FOR EACH STATEMENT EXECUTE FUNCTION guard_cloud_initial_delete_capture();`],
    "privilege-tightening": [`REVOKE ALL ON FUNCTION cloud_initial_delete_capture_source(uuid,boolean),guard_cloud_initial_delete_capture(),
  require_cloud_initial_delete_capture(),admit_cloud_initial_delete_capture(uuid,bytea,boolean) FROM PUBLIC;`],
  },
  "0187_cloud_v2_login_refresh.sql": {
    "privilege-tightening": ["REVOKE ALL ON FUNCTION cloud_v2_login_changed() FROM PUBLIC;"],
  },
  "0184_cloud_v2_live_authority.sql": {
    // The function is new and trigger-only; no existing caller loses a grant.
    "privilege-tightening": ["REVOKE ALL ON FUNCTION revoke_cloud_v2_security_access() FROM PUBLIC;"],
  },
  "0189_cloud_v2_session_signout.sql": {},
  "0201_cloud_v2_app_sessions.sql": {},
  "0202_cloud_v2_prompt_outbox.sql": {
    "privilege-tightening": ["fence_cloud_v2_prompts()", "erase_cloud_v2_chat_prompts()"]
      .map(signature => `REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;`),
  },
  "0203_organization_mcp_extensions.sql": {
    // Only withdraws default PUBLIC EXECUTE from new trigger-only functions.
    "privilege-tightening": [
      "REVOKE ALL ON FUNCTION organization_mcp_changed() FROM PUBLIC;",
      "REVOKE ALL ON FUNCTION organization_mcp_sign_in_changed() FROM PUBLIC;",
    ],
  },
  "0180_cloud_initial_delete_periodic_checkpoint.sql": {},
  "0178_cloud_owner_existing_delete.sql": {},
  "0177_cloud_owner_discard_delete.sql": {
    "new-table-privileges": ["REVOKE ALL ON cloud_workspace_owner_delete_receipts,cloud_workspace_owner_delete_dispositions FROM PUBLIC,zeros_app;"],
    "truncate-guard": [
      `CREATE TRIGGER cloud_owner_delete_receipt_no_truncate BEFORE TRUNCATE ON cloud_workspace_owner_delete_receipts
  FOR EACH STATEMENT EXECUTE FUNCTION guard_cloud_owner_delete_receipt();`,
      `CREATE TRIGGER cloud_owner_delete_disposition_no_truncate BEFORE TRUNCATE ON cloud_workspace_owner_delete_dispositions
  FOR EACH STATEMENT EXECUTE FUNCTION guard_cloud_owner_delete_disposition();`,
    ],
    "privilege-tightening": [`REVOKE ALL ON FUNCTION cloud_owner_delete_source(uuid),guard_cloud_owner_delete_receipt(),guard_cloud_owner_delete_disposition(),
  cloud_owner_delete_current(uuid),cloud_owner_delete_hold_intent(),require_cloud_owner_delete_atomic(),cloud_owner_delete_hold_source(),
  cloud_owner_delete_lock_recovery_source(),cloud_owner_delete_hold_capture_facts(),cloud_owner_delete_hold_data() FROM PUBLIC;`],
  },
  "0174_cloud_lifecycle_scheduling.sql": {
    "privilege-tightening": [
      "cloud_lifecycle_allocation_wait_status(uuid)",
      "preserve_cloud_lifecycle_allocation_wait()",
      "require_cloud_lifecycle_allocation_dependency()",
      "cloud_lifecycle_allocation_wait_jobs()",
      "cloud_lifecycle_allocation_settled_jobs()",
      "cloud_lifecycle_allocation_scope_jobs()",
      "retire_cloud_lifecycle_allocation_wait()",
      "purge_cloud_lifecycle_allocation_waits()",
    ].map(signature => `REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;`),
    // Only the new scheduling data follows the pre-existing erasure boundary.
    "new-scheduling-purge": [`CREATE FUNCTION purge_cloud_lifecycle_allocation_waits() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  DELETE FROM cloud_workspace_lifecycle_allocation_waits WHERE workspace_id=NEW.id AND org_id=NEW.org_id;
  RETURN NEW;
END $$;`],
  },
  "0176_cloud_checkpoint_history_recovery.sql": {
    "widen-check": ["ALTER TABLE cloud_agent_credential_source_retirements DROP CONSTRAINT cloud_agent_credential_source_retirements_proof_kind_check;"],
    "new-table-privileges": [
      "REVOKE ALL ON cloud_workspace_owner_recovery_retries FROM PUBLIC,zeros_app;",
      "REVOKE UPDATE,TRUNCATE ON cloud_agent_checkpoint_history_snapshots FROM PUBLIC,zeros_app;",
    ],
    "truncate-guard": [
      `CREATE TRIGGER cloud_owner_recovery_retry_no_truncate BEFORE TRUNCATE ON cloud_workspace_owner_recovery_retries
  FOR EACH STATEMENT EXECUTE FUNCTION preserve_cloud_owner_recovery_retry();`,
      `CREATE TRIGGER cloud_checkpoint_history_snapshot_no_truncate BEFORE TRUNCATE ON cloud_agent_checkpoint_history_snapshots
  FOR EACH STATEMENT EXECUTE FUNCTION preserve_cloud_checkpoint_history_snapshot();`,
    ],
    "privilege-tightening": [
      "REVOKE ALL ON FUNCTION cloud_owner_discard_history_receipt(uuid),preserve_cloud_checkpoint_history_snapshot() FROM PUBLIC;",
      `REVOKE ALL ON FUNCTION cloud_owner_recovery_retry_ready(uuid,uuid,uuid,uuid),preserve_cloud_owner_recovery_retry(),
  require_cloud_owner_recovery_retry_transition(),cloud_owner_discard_transition_receipt(uuid,uuid,uuid,integer) FROM PUBLIC;`,
    ],
    // N-1 cleanup writers may skip only the original positively lost source
    // through an immutable operator retry of its exact discard transition.
    "owner-retry-lost-cleanup": [`CREATE OR REPLACE FUNCTION cloud_owner_discard_skip_lost_cleanup() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  IF NEW.operation IN ('stop','delete') AND NEW.requested_by IS NULL AND NOT NEW.affects_workspace
    AND cloud_owner_discard_transition_receipt(NEW.generation_transition_id,NEW.workspace_id,NEW.org_id,NEW.generation) IS NOT NULL THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END $$;`],
  },
  "0149_cloud_rollout_flags.sql": {
    // A guard that rejects TRUNCATE cannot truncate.
    "truncate-guard": [`CREATE TRIGGER cloud_rollout_flag_changes_no_truncate
  BEFORE TRUNCATE ON cloud_rollout_flag_changes FOR EACH STATEMENT
  EXECUTE FUNCTION reject_cloud_rollout_flag_change_mutation();`],
    // REVOKE only narrows the 0004 default DML grant and PUBLIC's EXECUTE.
    "privilege-tightening": [
      "REVOKE ALL ON FUNCTION reject_cloud_rollout_flag_change_mutation() FROM PUBLIC;",
      "REVOKE ALL ON cloud_rollout_flags FROM PUBLIC, zeros_app;",
      "REVOKE ALL ON cloud_rollout_flag_changes FROM PUBLIC, zeros_app;",
    ],
  },
  // The constraint is re-added at once with one more allowed purpose.
  "0141_cloud_runtime_images.sql": {
    "widen-check": ["ALTER TABLE cloud_builder_vm_operations DROP CONSTRAINT cloud_builder_vm_operations_purpose_check;"],
  },
  "0142_cloud_workspace_data_purge.sql": {
    "retain-transfer-audit": ["ALTER TABLE cloud_workspace_allocation_transfers DROP CONSTRAINT cloud_workspace_allocation_tr_transition_id_workspace_id_o_fkey;"],
  },
};
// Exact reviewed function body, including quoted SQL. Changing its semantics or
// even formatting requires updating this review pin and compatibility evidence.
const computerNamedPinDigest = "8ec827f17e5dd360032affa81051498682ab39b8c355284f5b341f30e8126258";
const providerRecoveryEvidenceDigest = "e5f93ac17017bc01286ac0e856530ed299bfb0307622f8f2b850d4d0590993ed";
const authorityDigest = "797f837c345244da5af77d503614c9ddf3abb03048998a0081b98a3c2512ab30";
const deletedBootPointerDigest = "9cff55a9f31819e2468f331b64d2ba978b0e1dd2bdb39d332dad892fe49fc562";
const authorityCacheExemptionDigest = "414aa4d5653660ef6eee4300d1e52889ba36e9ca26f325c12b574ad4b0ad86b7";
// New recovery metadata is erased only after the existing request erasure is
// authorized. The replacement purge predicate retains the existing fences and
// additionally refuses unsaved recoveries or unresolved provider dispatches.
const finalSavePurgeDigest = "06350d1e7c16d53a5dd4b49171ff868755547a455e12fc92e1419dca28d86da1";
const finalSavePurgeAuthorityDigest = "1ffca4f787df85c473fe19c450b7cac2729c504aac4853f54a5d8a1f21b0dfee";
// 0172 changes only the unresolved-history predicates: an exact owner-only
// discard is a separate disposition, never final proof or dispatch authority.
const ownerDiscardHistoryDigest = "b51397a2eba733a22244bab9ca0059e0ad2e9f64b75992922f98b6ffd695b5df";
const ownerDiscardPurgeDigest = "552d05c7361c026239ef4b08f72ff6f2e6a5514a1a334e52f8e07d4a80a44318";
// Optional 0173 companions retain v1 receipt behavior and add only the exact
// safety Stop disposition. Pin whole statements, including every refusal.
const ownerDiscardSafetyDigests: Record<string,string> = {
  "owner-discard-safety-guard": "431be2403d3b46db9f60e943da9fac9799ee75b387058091420d188a0066e4c7",
  "owner-discard-safety-disposition": "59c024f127915c9ec65528fc7bf32bf23c7e4cde107541ef99734269663bf9d5",
  "owner-discard-safety-retirement": "674a58e6886c9341a1d8ddde10eec3dea1da964e08ef70f82faa0a1331b57aff",
  "owner-discard-safety-transition": "6468791de8211c3fdf74a0678d419ca5dc65275f894ea5bd81563e5422a1bb3f",
};

// These whole statements preserve real save proof and the existing provider
// retirement/erasure gates, adding only exact never-started candidate custody.
const unstartedCandidateDigests: Record<string,string> = {
  "candidate-dispatch": "09044968651f6f51f34f1ab4d59eae410615930dc11f3fa73294cd766dd0801e",
  "candidate-history": "a35f1bea1be1d8960ab3fec7a5ee23e5e3c81ca78608b18bb33fa16dec8e56a6",
  "candidate-purge": "cde2e5c569b87bfd6adc2bd373f954db82c661c55df557c336054ef649968f0f",
};

// Explicit complete loss permits one ordinary Delete. Pin only these scoped
// extensions; checkpoint proof and physical data-purge authority stay intact.
const ownerDeleteDigests: Record<string,string> = {
  "owner-delete-disposition": "08da6b4a619fe610dedf0b426655d18d2929c6c97e7ce04aa5fb118dfead01c9",
  "owner-delete-dispatch": "46cf98bf6c907f4da51b586f5263c50f8152d2d3be240256595e131dcfbe34e8",
  "owner-delete-failure": "97dd1238301f36de9a27188a8637289ed8ce7a0c7bac854c184281712471667f",
  "owner-delete-erasure": "f9ad30f4845bbb178eede1256a90014ae24f3c473dd525d967395d438529b184",
};

// One first-source completion retains the complete pre-binding recovery.
const initialDeleteSourceDigest = "73ff2ed9852c36aff906dc03c688e7bb1036d83db04c7f533f88979b22916a5b";
// Only durable periodic checkpoints from the same engine may precede the first capture.
const initialDeletePeriodicSourceDigest = "d4e1a6ee0a5346f91b6c9765f9449406f982464235ff7c9cc2cf7e4752fe249a";
// Session sign-out still retires app access. Only its VM/token stop is removed;
// account, organization and workspace revocation retain the complete fence.
const cloudV2SessionSignoutDigest = "db5bb0cb92d159a89301d5ae5fab410e37ce4bd853b2ca99e2a7b0a4163fa7d9";

// A device sign-out retires only app tickets for the exact verified WorkOS sid.
const cloudV2AppSessionSignoutDigest = "747fffcd9a89b551618180d11016f3c79018a9f5364c648dc4ce4618ee85d3b4";

// Additive erasure of only the new outbox tables, on existing authorized
// workspace/chat deletion and account/membership loss; not device sign-out.
const cloudV2PromptErasureDigests: Record<string, string> = {
  "prompt-erasure": "23435db47b7ff78bd18959be462f4a56554d22d0308141b5bf91f8dece7e180c",
  "chat-prompt-erasure": "f60ad7f894f37de2af9632bcab7104db5cdc4db0310063c8c37244109ea8f8a5",
};

// Same trigger signatures and privileges; legacy name scopes keep their prior
// behavior, while newly ID-bound definitions notify only the original source.
const mcpRepositoryIdentityDigests: Record<string, string> = {
  "mcp-identity-notifications": "28a5a69a74521b08e909381558fd8d22a60bb74e6ee863ba73e7417e78c3345e",
  "mcp-identity-sign-in": "87e62308e27c9f4fe1811cb4d3ff9502f34325c70d1669aa4d1f459fcfc1b58e",
};

// Exact additions retain prior save proof and physical-purge authority.
const ownerExistingDeleteDigests: Record<string,string> = {
  "new-table-privileges": "5dcd878e4e2935bddcf73f215d27bd635dde05c6ecea4e29b07911e0ed542699",
  "truncate-guard": "94c229ad90475d9cf2c51ea2534669c2465b63d3adc5fc3677145e93172c942a",
  "privilege-tightening": "278774e5015f08a153b37fc287b31c7de58781684701fa299a43af6ba4eda15d",
  "retired-stop-enrollment": "0d2ee62ce3ee74c6b70e4d3a4659b5cdc2294f80990ad6ad3c231bcd8764be07",
  "existing-delete-disposition": "7868657bef6e6df6b152e35fa83c4640d88c8977fdb3d4a088279a38b5933614",
  "existing-delete-dispatch": "3b94db9135e9f621335c2dd4d47d31b66d12bdb0b261cdb8d6e53cb9e28c6433",
  "existing-delete-failure": "34425ace259b828584dc44bdedc4a23bbcc656a0ce02dfa25ae193d9b9783f68",
  "existing-delete-erasure": "b1486df5cbb74afeb49e1d2b63c2f5ee5db1332cdcb6f6544bbedabbabd9f0db",
  "existing-delete-source-hold": "a3d84af36e73438c73537c690e97f6fdd1c76b905c63a966be6037bf1d0f4833",
  "existing-delete-capture-hold": "f6a39e1eaa5b9806bcb729cd8806f313ca9ace516a42e346ea94cf25d529b3ed",
  "existing-delete-data-hold": "0258ee7a3527eb0834a4cf6b51706d624a1fed430f7e2d702374930f5dfcabc6",
};

/** Split only at top-level SQL semicolons. Dollar bodies, nested comments and
 * quoted values remain intact; an annotation inside a function cannot exempt
 * a nested destructive statement. The ordinary guard still inspects all body
 * statements in every segment that was not explicitly exempted. */
function statements(sql: string): { text: string; header: string }[] {
  const result: { text: string; header: string }[] = [];
  let start = 0, code = -1, i = 0;
  while (i < sql.length) {
    if (/\s/.test(sql[i]!)) { i++; continue; }
    if (sql.startsWith("--", i)) {
      const end = sql.indexOf("\n", i + 2);
      i = end < 0 ? sql.length : end + 1;
      continue;
    }
    if (sql.startsWith("/*", i)) {
      let depth = 1; i += 2;
      while (i < sql.length && depth) {
        if (sql.startsWith("/*", i)) { depth++; i += 2; }
        else if (sql.startsWith("*/", i)) { depth--; i += 2; }
        else i++;
      }
      if (depth) throw new Error("Unterminated migration comment");
      continue;
    }
    if (code < 0) code = i;
    const quote = sql[i];
    if (quote === "'" || quote === '"') {
      const escaped = quote === "'" && /[eE]/.test(sql[i - 1] ?? "") && !/[\w$]/.test(sql[i - 2] ?? "");
      i++;
      let closed = false;
      while (i < sql.length) {
        if (escaped && sql[i] === "\\") { i += 2; continue; }
        if (sql[i++] === quote) {
          if (sql[i] === quote) { i++; continue; }
          closed = true; break;
        }
      }
      if (!closed) throw new Error("Unterminated migration quote");
      continue;
    }
    const dollar = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))?.[0];
    if (dollar) {
      const end = sql.indexOf(dollar, i + dollar.length);
      if (end < 0) throw new Error("Unterminated migration body");
      i = end + dollar.length; continue;
    }
    if (sql[i++] === ";") {
      result.push({ header: sql.slice(start, code), text: sql.slice(code, i) });
      start = i; code = -1;
    }
  }
  if (code >= 0) result.push({ header: sql.slice(start, code), text: sql.slice(code) });
  return result;
}

const cloudWorkspaceRecoveryDigests: Readonly<Record<string, readonly string[]>> = {
  "privilege-tightening": [
    "8f6eb420e5cd2b1b73f46b9b6e2629c9e3dd937caa51e48c59155de5c063debc",
    "9a7372040640bd57095cfd4361c7707723076ce167615303435091ab43bee787",
  ],
};
const cloudPushSignalsDigests: Readonly<Record<string, readonly string[]>> = {
  "catalog-notification-channel": ["976954fcbaadbb9bd483ab049b34bfb12a6db5ab71ea6b88f4179c06e850dd1d"],
  "privilege-tightening": ["af0d8ba056b2a04ee390886ef057732b2e0ace426122847922fcef3d028ce504"],
};
const organizationSeatStateDigests: Readonly<Record<string, readonly string[]>> = {
  "privilege-tightening": [
    "9f9f228180ab38795ee1df6de07ada3249d5e94f39de1126941790ba6eb55b51",
    "1d791e58bfe187af2d205aaf3a846360616eeb9b331565b739b5c94e83ce1abe",
    "edb77ed74a2c3fb20586bab795bd8d49ac9bbca1381fad7a4c52e85f1e6c3477",
    "c2c0b6576a23c399143944742c2e08fbe70686ef4b5177ac30884605523e53a9",
    "0f645e32b8c0867a45733b9bcc7fb606655b8d1351e48c061b85b0102d8d3141",
  ],
  "seat-projection-refresh": ["3e01db04557b8d34ac9c9c6d1ba4cc6373eb230002ad689b5431738070c3ebde"],
  "seat-trigger-order": ["6ef9e7a9004f7e6bd9cd4115e8e9172489732ccd9bd968eb0615a1fe0c6a0649"],
  "stored-seat-read": [
    "2e87af29a12ce04c2f26808b016639293bd16bdf042f073c1944c80867645247",
    "b20fbba574bf3ae9904de355ca772c1a4a3b0844204e74323ed9a57f8371dafc",
  ],
};
const cloudMembershipAccessDigests: Readonly<Record<string, readonly string[]>> = {
  "optional-source-fingerprint": [
    "dbeaf0af340842ca6f74aa4f832f4a6e5d6b14e6d9aad5b5f74be3c8a7021d51"
  ],
  "execution-signature-compatibility": [
    "b04d62edd5cec850f0a1a8f798fa0e414048e6076599b31f75e07dc07a7f9eae"
  ],
  "membership-source-cutoff": [
    "bb5eb464adebd8abf1ec25e03b3e222bb76edcf81eab7373ce669baa84d3b282",
    "234689248750e4377a8206cf50c2c57c2ad5dbb71b001e29798738d22af254a8",
    "026d26711f41d9bb80fa1439ba9e41a0a2c272b501e5a0835703e421a585198c"
  ]
};
const cloudTeamOwnershipDigests: Readonly<Record<string, readonly string[]>> = {
  "nullable-cloud-creator": ["3b8599d97e757c1ee25a51f12c5207c538110c3d75ba1a4899dca868068bc258"],
  "cloud-creator-loss": ["6bdf9914aa9386dd4bda52f25a24ec89459a4ef80c6d0696974c808ee5eb8bef"],
  "privilege-tightening": [
    "1212738d8207110d8b5acfba7fe6b9d835833ef928456efd5da7b4725f1de013",
    "d6b3ecb2ee971bc4977ead4c1854b6b4043e163c3759d48e84aa275bb49a209e",
    "a5a9b33c10602776fc286974c588e27b577d441cbc8fdd5ba4dbd2b3d9ff1be3",
  ],
};
const cloudTurnSurvivesSenderDigests: Readonly<Record<string, readonly string[]>> = {
  "execution-sender-continuation": ["21ddfd673a7caee94bcb6cbb6d3bb2768e3250814fbbdd3fb33b329245ae1e4d"],
};
const cloudExecutionPayerDigests: Readonly<Record<string, readonly string[]>> = {
  "privilege-tightening": ["731bdbca9284f4ccb2dfdd6c6aef2708d84b37a91589f371cb3bf41363b1d346"],
  "execution-payer-revocation": ["ddd39124e45280cf813bea37cd1ddff56728557558b2a2aafeabc759fa07cfb3"],
};
const cloudExecutionPersonDigests: Readonly<Record<string, readonly string[]>> = {
  "privilege-tightening": [
    "2e79182cec4eb56f03c59604bf44749a27d27d899d9fb0b23dc5cc3186f4ffa1",
    "e8042a3f7ee1046f7de7aca049ccb40a4f84b1898829166b2b102855eca9f559",
    "111911b33f4c4f4d72416591fb269ebef7e8dc47185083d5da773b029c99b78d",
  ],
  "execution-person-cutoff": ["2cc0f48d9ebbe382a5dd40a164434a8f18d74836cdc95e79888ad821e4df566d"],
  "execution-person-revocation": [
    "f104c1753a222ef8e0943a0f4dfd92b62e764a66710dfd6bf7f36dd21eaae538",
    "a57acfbda9d73d3049d60bc05741bcea9d45e5626990612d4bfe151a62e1f91e",
  ],
};
const cloudExecutionActivationDigests: Readonly<Record<string, readonly string[]>> = {
  "execution-protocol-fence": ["f517b301b8cdf2d2fb9d4f43fa8ef5ddb5a741e6fd32c3e08545ec63d6d9cacd"],
  "execution-operator-authority": [
    "f302fa2aa3b0c26f16c8b69a071806a3ee1654cabee1f6e09202d7867a3843e6",
    "45be59015a54b104686560b7f1f61dea02506adb7a5630393ed73bb334b04f60",
  ],
};
const cloudExecutionDigests: Readonly<Record<string, readonly string[]>> = {
  "execution-material-erasure": ["83735358794b8dce0d2bf3fba5f98d1245a1a23dbd472fc3c982410bb240a4aa"],
  "execution-environment-gate": ["4e0e3feea583fb096bdcfa4ed6d182aca36eba39745e29b9c1dfca1d9cae75cb"],
  "execution-sender-fence": ["a2b4c5f3744274eec9ff9d42eeefb164574d4c52ebc46e2290404b465f3403ba"],
  "privilege-tightening": [
    "565f9f0428190d5a3c45ba480ad68658536a716494c61ef8e2f244b7ce3c076e",
    "4c2772c82f7532598cc9b74adcbff2c7e54070e00f4f63fbdc36b8de71427b03",
  ],
};

const organizationAccessDigests: Readonly<Record<string, readonly string[]>> = {
  "organization-cloud": [
    "898c01c4570e51a93794be0c035fa1f7e6f8def43a2ddfac6403023a1243f014",
  ],
  "organization-seats": [
    "79a8a00bc1610194956c3e5f2cf24c63ec67165c2e7f4553d6297acbc186ec07",
    "e2c3e24633e7c87f15aa6e2e6773871e0d5d9f526f3b052593549f56663d5063",
  ],
  "plan-recheck": [
    "027931e8766834eeafe0b28f4c7a7fb327b12588bffd3e193a9bbd1bf6a6ddee",
    "0eec2e6d8dacd1d1e86fd47a32d6594364c76b86055f3e27bda18acb844454bd",
  ],
};

// 0262 redefines cloud_github_actor_fingerprint with the same signature and value; only its row filter admits an enabled Personal organization.
const personalCloudDigests: Readonly<Record<string, readonly string[]>> = {
  "personal-cloud-fingerprint": ["f3cf0a0115ff2ba1d5284ef2fb814d7117579832d9a3564bddfd4143f9f423f0"],
};

const cloudHistoryCountTransitionDigest = "7b529e5609509ae4a2414e777c7c4cad24f0bfb9fcda80398e86aee035f7f34c";

export function applyReviewedExpandExceptions(file: string, sql: string): string {
  if (!sql.includes("zeros-expand-exception:")) return sql;
  const exact = reviewed[file];
  if (!exact) throw new Error("Expand exceptions are reviewed only for listed migrations");
  let accepted = 0;
  const output = statements(sql).map(({ header, text }) => {
    const annotations = [...header.matchAll(/^-- zeros-expand-exception: ([a-z-]+) (\S[^\r\n]{15,})$/gm)];
    if (!annotations.length) return header + text;
    if (annotations.length !== 1) throw new Error("An expand exception must annotate exactly one statement");
    const rule = annotations[0]![1]!;
    const statement = text.replace(/\r\n/g, "\n").trim();
    const allowed = exact[rule]?.includes(statement) ||
      (file === "0387_ops_organization_plans.sql" && rule === "plan-removal" &&
        createHash("sha256").update(statement).digest("hex") === "9379491d6897ac7e2249351eda39dc65addad60167fc6f83b992582fc1b9213f") ||
      (file === "0386_organization_plan_access.sql" && organizationAccessDigests[rule]?.includes(createHash("sha256").update(statement).digest("hex"))) ||
      (file === "0252_cloud_chat_cache.sql" && rule === "cache-count-transition" &&
        createHash("sha256").update(statement).digest("hex") === cloudHistoryCountTransitionDigest) ||
      (file === "0250_cloud_workspace_recovery.sql" && cloudWorkspaceRecoveryDigests[rule]?.includes(createHash("sha256").update(statement).digest("hex"))) ||
      (file === "0249_organization_seat_state.sql" && organizationSeatStateDigests[rule]?.includes(createHash("sha256").update(statement).digest("hex"))) ||
      (file === "0248_cloud_push_signals.sql" && cloudPushSignalsDigests[rule]?.includes(createHash("sha256").update(statement).digest("hex"))) ||
      (file === "0247_cloud_membership_access.sql" && cloudMembershipAccessDigests[rule]?.includes(createHash("sha256").update(statement).digest("hex"))) ||
      (file === "0246_cloud_team_ownership.sql" && cloudTeamOwnershipDigests[rule]?.includes(createHash("sha256").update(statement).digest("hex"))) ||
      (file === "0254_cloud_turn_survives_sender.sql" && cloudTurnSurvivesSenderDigests[rule]?.includes(createHash("sha256").update(statement).digest("hex"))) ||
      (file === "0262_cloud_organization_enabled.sql" && personalCloudDigests[rule]?.includes(createHash("sha256").update(statement).digest("hex"))) ||
      (file === "0245_cloud_execution_payer.sql" && cloudExecutionPayerDigests[rule]?.includes(createHash("sha256").update(statement).digest("hex"))) ||
      (file === "0243_cloud_execution_person_authority.sql" && cloudExecutionPersonDigests[rule]?.includes(createHash("sha256").update(statement).digest("hex"))) ||
      (file === "0240_cloud_execution_activation.sql" && cloudExecutionActivationDigests[rule]?.includes(createHash("sha256").update(statement).digest("hex"))) ||
      (file === "0239_cloud_execution_contexts.sql" && cloudExecutionDigests[rule]?.includes(createHash("sha256").update(statement).digest("hex"))) ||
      (rule === "allocation-authority" && file === "0136_cloud_runtime_transfers.sql" &&
      createHash("sha256").update(statement).digest("hex") === authorityDigest) ||
      (rule === "deleted-boot-pointer" && file === "0142_cloud_workspace_data_purge.sql" &&
        createHash("sha256").update(statement).digest("hex") === deletedBootPointerDigest) ||
      (rule === "computer-named-pin" && file === "0145_cloud_computer_named_snapshots.sql" &&
        createHash("sha256").update(statement).digest("hex") === computerNamedPinDigest) ||
      (rule === "provider-recovery-evidence" && file === "0146_cloud_provider_snapshot_recovery.sql" &&
        createHash("sha256").update(statement).digest("hex") === providerRecoveryEvidenceDigest) ||
      (rule === "authority-cache-exemption" && file === "0158_cloud_drift_inventory_pacing.sql" &&
        createHash("sha256").update(statement).digest("hex") === authorityCacheExemptionDigest) ||
      (rule === "final-save-purge" && file === "0171_cloud_final_save_recovery.sql" &&
        createHash("sha256").update(statement).digest("hex") === finalSavePurgeDigest) ||
      (rule === "final-save-purge-authority" && file === "0171_cloud_final_save_recovery.sql" &&
        createHash("sha256").update(statement).digest("hex") === finalSavePurgeAuthorityDigest) ||
      (rule === "owner-discard-history" && file === "0172_cloud_owner_checkpoint_recovery.sql" &&
        createHash("sha256").update(statement).digest("hex") === ownerDiscardHistoryDigest) ||
      (rule === "owner-discard-purge" && file === "0172_cloud_owner_checkpoint_recovery.sql" &&
        createHash("sha256").update(statement).digest("hex") === ownerDiscardPurgeDigest) ||
      (file === "0173_cloud_owner_recovery_safety_stop.sql" &&
        createHash("sha256").update(statement).digest("hex") === ownerDiscardSafetyDigests[rule]) ||
      (file === "0175_cloud_unstarted_candidate_cleanup.sql" &&
        createHash("sha256").update(statement).digest("hex") === unstartedCandidateDigests[rule]) ||
      (file === "0177_cloud_owner_discard_delete.sql" &&
        createHash("sha256").update(statement).digest("hex") === ownerDeleteDigests[rule]) ||
      (file === "0179_cloud_initial_delete_capture.sql" && rule === "initial-delete-source" &&
        createHash("sha256").update(statement).digest("hex") === initialDeleteSourceDigest) ||
      (file === "0180_cloud_initial_delete_periodic_checkpoint.sql" && rule === "initial-delete-periodic-source" &&
        createHash("sha256").update(statement).digest("hex") === initialDeletePeriodicSourceDigest) ||
      (file === "0189_cloud_v2_session_signout.sql" && rule === "session-signout" &&
        createHash("sha256").update(statement).digest("hex") === cloudV2SessionSignoutDigest) ||
      (file === "0201_cloud_v2_app_sessions.sql" && rule === "session-scoped-signout" &&
        createHash("sha256").update(statement).digest("hex") === cloudV2AppSessionSignoutDigest) ||
      (file === "0202_cloud_v2_prompt_outbox.sql" &&
        createHash("sha256").update(statement).digest("hex") === cloudV2PromptErasureDigests[rule]) ||
      (file === "0213_mcp_repository_identities.sql" &&
        createHash("sha256").update(statement).digest("hex") === mcpRepositoryIdentityDigests[rule]) ||
      (file === "0178_cloud_owner_existing_delete.sql" &&
        createHash("sha256").update(statement).digest("hex") === ownerExistingDeleteDigests[rule]);
    if (!allowed) throw new Error("Expand exception does not match its exact reviewed statement");
    accepted++;
    return "\n";
  }).join("\n");
  if (accepted !== (sql.match(/zeros-expand-exception:/g)?.length ?? 0))
    throw new Error("Expand exception must be a complete annotation before a top-level statement");
  return output;
}
