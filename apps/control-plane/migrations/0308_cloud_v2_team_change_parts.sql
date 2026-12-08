-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Each team invalidation also names its part on zeros_cloud_v2_team_part (`<workspace>:detail` for the workspace,
-- checkout, follower and pin rows the workspace document reads; `<workspace>:history` for chats, messages, prompts and
-- edits), sent just before the unchanged zeros_cloud_v2_team notice. One transaction's notices arrive in the order
-- sent, so a listener (CLOUD_V2_TEAM_CHANGE_PARTS) that heard a part needs nothing from the bare notice after it;
-- a bare notice without one (an older trigger) still means every part. Older listeners never LISTEN to the new channel.
-- zeros-expand-exception: team-change-parts Adds a part notice before each team invalidation; the existing channel, payload and triggers are unchanged
CREATE OR REPLACE FUNCTION notify_cloud_v2_team_rows() RETURNS trigger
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
$$;
