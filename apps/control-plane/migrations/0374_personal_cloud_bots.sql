-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Roll back in one transaction by restoring cloud_v2_bots_owner USING from 0334,
-- then dropping bot_write and bot_delete on all three tables. Keep all rows.
-- The existing server still excludes Personal before binding app.bot_org_id.
ALTER POLICY cloud_v2_bots_owner ON cloud_v2_bots USING (
  owner_user_id=app_current_user()
  AND org_id=nullif(current_setting('app.bot_org_id',true),'')::uuid
  AND EXISTS (
    SELECT 1 FROM organization_members m
    JOIN users u ON u.id=m.user_id AND u.auth_status='active' AND u.deleted_at IS NULL
    JOIN organizations o ON o.id=m.org_id AND o.deleted_at IS NULL AND o.lifecycle_status='active'
      AND CASE WHEN o.is_personal THEN o.created_by=m.user_id AND current_setting('app.cloud_personal',true)='1'
               ELSE cloud_organization_enabled(o) END
    WHERE m.org_id=cloud_v2_bots.org_id AND m.user_id=cloud_v2_bots.owner_user_id
  )
);

-- WITH CHECK protects inserts and updates while allowing Stop to lock the
-- profile without editing it. Both child policies require a visible parent
-- in this exact organization. DELETE has no WITH CHECK.
CREATE POLICY bot_write ON cloud_v2_bots AS RESTRICTIVE USING (true) WITH CHECK (
  EXISTS (SELECT 1 FROM organizations o
    WHERE o.id=nullif(current_setting('app.bot_org_id',true),'')::uuid AND cloud_organization_enabled(o))
);
CREATE POLICY bot_delete ON cloud_v2_bots AS RESTRICTIVE FOR DELETE USING (
  EXISTS (SELECT 1 FROM organizations o
    WHERE o.id=nullif(current_setting('app.bot_org_id',true),'')::uuid AND cloud_organization_enabled(o))
);
CREATE POLICY bot_write ON cloud_v2_bot_turns AS RESTRICTIVE USING (true) WITH CHECK (
  EXISTS (SELECT 1 FROM organizations o
    WHERE o.id=nullif(current_setting('app.bot_org_id',true),'')::uuid AND cloud_organization_enabled(o))
);
CREATE POLICY bot_delete ON cloud_v2_bot_turns AS RESTRICTIVE FOR DELETE USING (
  EXISTS (SELECT 1 FROM organizations o
    WHERE o.id=nullif(current_setting('app.bot_org_id',true),'')::uuid AND cloud_organization_enabled(o))
);
CREATE POLICY bot_write ON cloud_v2_bot_queue AS RESTRICTIVE USING (true) WITH CHECK (
  EXISTS (SELECT 1 FROM organizations o
    WHERE o.id=nullif(current_setting('app.bot_org_id',true),'')::uuid AND cloud_organization_enabled(o))
);
CREATE POLICY bot_delete ON cloud_v2_bot_queue AS RESTRICTIVE FOR DELETE USING (
  EXISTS (SELECT 1 FROM organizations o
    WHERE o.id=nullif(current_setting('app.bot_org_id',true),'')::uuid AND cloud_organization_enabled(o))
);
