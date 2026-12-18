-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Always allow (Cust-MCP-Chat #1) sets one tool of a Zeros server from Ask to
-- Allow. Any UPDATE of organization_extensions ends the running cloud turns that
-- use the server (execution_mcp_definition_fence, 0239), which for an
-- organization server is every running turn in the organization, the chat
-- waiting on the Ask card included. A running turn keeps the rules it started
-- with until its next turn, so a change that only loosens Ask to Allow need not
-- end it: the turn stays stricter than the rule, never looser.
--
-- mcp_update_only_loosens_tools says whether an UPDATE is exactly that, and
-- when unsure says no, so the fence fires as before. It holds only when:
--   * the writer vouched, for this row at this revision, that it re-sealed the
--     same secrets (app.mcp_tool_rules_loosened, set by McpStore.allowTool
--     only), since the envelope is sealed to the revision and cannot be
--     compared here;
--   * the revision moves by one, repository_identity_revision follows it as
--     allowTool moves it, and no other column changes (updated_at aside);
--   * the configuration is unchanged apart from tool_permissions and
--     disabled_tools, and its defaults are unchanged;
--   * every tool rule is unchanged, or moves from Ask to Allow, or is a new
--     Allow where neither default is Off (so the tool was Ask or Allow), or is
--     dropped from Ask or Allow under Allow defaults (stored form: Allow is not
--     kept as a rule when every default is Allow);
--   * disabled_tools, which runtimes without tool_permissions read, only loses
--     tools that moved from Ask to Allow.
-- Tightening, Off, a defaults change, the URL, headers, command, secrets,
-- owner, repository, sign-in binding, or any other column still fence, as does
-- a loosening saved from the drawer (no vouching) or mixed with anything else.
CREATE FUNCTION mcp_tool_rules_of(config jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  -- McpStore's toolPermissionsOf: a row without tool_permissions has its Off tools in disabled_tools (none for stdio).
  -- NULL when the stored form is not one this check understands.
  SELECT CASE
    WHEN config ? 'tool_permissions' THEN CASE WHEN jsonb_typeof(config->'tool_permissions') = 'object' THEN config->'tool_permissions' END
    WHEN config->>'transport' = 'stdio' OR NOT config ? 'disabled_tools' THEN '{"v":1}'::jsonb
    WHEN jsonb_typeof(config->'disabled_tools') <> 'array' THEN NULL
    ELSE jsonb_build_object('v', 1, 'tools', coalesce((SELECT jsonb_object_agg(tool, 'off')
      FROM jsonb_array_elements_text(config->'disabled_tools') AS listed(tool)), '{}'::jsonb))
  END
$$;

CREATE FUNCTION mcp_update_only_loosens_tools(previous organization_extensions, following organization_extensions) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  kept text[] := ARRAY['revision','config','secret_envelope','repository_identity_revision','updated_at'];
  old_rules jsonb; new_rules jsonb; old_tools jsonb; new_tools jsonb; old_disabled jsonb; new_disabled jsonb;
  read_default text; changes_default text; tool text; before text; after text;
BEGIN
  IF coalesce(current_setting('app.mcp_tool_rules_loosened', true), '') <> following.id::text || ':' || following.revision::text THEN RETURN false; END IF;
  IF following.revision IS DISTINCT FROM previous.revision + 1 THEN RETURN false; END IF;
  IF following.repository_identity_revision IS DISTINCT FROM (CASE WHEN previous.repository_identity_revision = previous.revision
      THEN following.revision ELSE previous.repository_identity_revision END) THEN RETURN false; END IF;
  IF (to_jsonb(previous) - kept) IS DISTINCT FROM (to_jsonb(following) - kept) THEN RETURN false; END IF;
  IF (previous.config - ARRAY['tool_permissions','disabled_tools']) IS DISTINCT FROM (following.config - ARRAY['tool_permissions','disabled_tools'])
    THEN RETURN false; END IF;
  old_rules := mcp_tool_rules_of(previous.config); new_rules := mcp_tool_rules_of(following.config);
  IF old_rules IS NULL OR new_rules IS NULL THEN RETURN false; END IF;
  IF (old_rules - ARRAY['defaults','tools']) IS DISTINCT FROM '{"v":1}'::jsonb OR (new_rules - ARRAY['defaults','tools']) IS DISTINCT FROM '{"v":1}'::jsonb
    THEN RETURN false; END IF;
  IF jsonb_typeof(coalesce(old_rules->'defaults', '{}'::jsonb)) <> 'object' OR jsonb_typeof(coalesce(new_rules->'defaults', '{}'::jsonb)) <> 'object'
    THEN RETURN false; END IF;
  read_default := coalesce(old_rules#>>'{defaults,read_only}', 'allow'); changes_default := coalesce(old_rules#>>'{defaults,changes}', 'allow');
  IF read_default NOT IN ('off','ask','allow') OR changes_default NOT IN ('off','ask','allow')
    OR read_default IS DISTINCT FROM coalesce(new_rules#>>'{defaults,read_only}', 'allow')
    OR changes_default IS DISTINCT FROM coalesce(new_rules#>>'{defaults,changes}', 'allow')
    OR ((old_rules->'defaults') - ARRAY['read_only','changes']) IS DISTINCT FROM ((new_rules->'defaults') - ARRAY['read_only','changes'])
    THEN RETURN false; END IF;
  old_tools := coalesce(old_rules->'tools', '{}'::jsonb); new_tools := coalesce(new_rules->'tools', '{}'::jsonb);
  IF jsonb_typeof(old_tools) <> 'object' OR jsonb_typeof(new_tools) <> 'object' THEN RETURN false; END IF;
  FOR tool IN SELECT jsonb_object_keys(old_tools || new_tools) LOOP
    IF jsonb_typeof(old_tools->tool) IS DISTINCT FROM 'string' AND old_tools ? tool THEN RETURN false; END IF;
    IF jsonb_typeof(new_tools->tool) IS DISTINCT FROM 'string' AND new_tools ? tool THEN RETURN false; END IF;
    before := old_tools->>tool; after := new_tools->>tool;
    CONTINUE WHEN before IS NOT DISTINCT FROM after;
    -- Ask to Allow, or a new Allow for a tool whose group default could only have been Ask or Allow.
    CONTINUE WHEN after = 'allow' AND (before = 'ask' OR (before IS NULL AND read_default <> 'off' AND changes_default <> 'off'));
    -- A rule dropped under Allow defaults: the tool is Allow.
    CONTINUE WHEN after IS NULL AND before IN ('ask','allow') AND read_default = 'allow' AND changes_default = 'allow';
    RETURN false;
  END LOOP;
  old_disabled := previous.config->'disabled_tools'; new_disabled := following.config->'disabled_tools';
  IF following.config->>'transport' = 'stdio' THEN RETURN old_disabled IS NOT DISTINCT FROM new_disabled; END IF;
  old_disabled := coalesce(old_disabled, '[]'::jsonb); new_disabled := coalesce(new_disabled, '[]'::jsonb);
  IF jsonb_typeof(old_disabled) <> 'array' OR jsonb_typeof(new_disabled) <> 'array' THEN RETURN false; END IF;
  -- Nothing newly listed, and a tool no longer listed went from Ask to Allow.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(new_disabled) AS listed(value) WHERE NOT old_disabled @> jsonb_build_array(listed.value))
    THEN RETURN false; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(old_disabled) AS listed(value)
      WHERE NOT new_disabled @> jsonb_build_array(listed.value)
        AND (jsonb_typeof(listed.value) <> 'string' OR old_tools->>(listed.value#>>'{}') IS DISTINCT FROM 'ask'
          OR coalesce(new_tools->>(listed.value#>>'{}'), 'allow') <> 'allow'))
    THEN RETURN false; END IF;
  RETURN true;
END;
$$;

CREATE TRIGGER execution_mcp_definition_delete_fence AFTER DELETE ON organization_extensions
  FOR EACH ROW EXECUTE FUNCTION fence_cloud_execution_authority();

-- zeros-expand-exception: mcp-loosening-fence Same name and function; a DELETE fences through the trigger above, and an UPDATE that only loosens Ask to Allow no longer fences.
CREATE OR REPLACE TRIGGER execution_mcp_definition_fence AFTER UPDATE ON organization_extensions
  FOR EACH ROW WHEN (NOT mcp_update_only_loosens_tools(OLD, NEW))
  EXECUTE FUNCTION fence_cloud_execution_authority();
