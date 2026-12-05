import type pg from "pg";
import type { AuthedUser } from "../auth.js";
import { HttpError } from "../authz.js";
import type { CloudAgentCredentialKeys } from "../agent-credentials/agent-credential-envelope.js";
import { withSystemTx } from "../db.js";
import { IOS_PUSH_ACTIVITY_LIMIT, IOS_PUSH_INSTALLATION_LIMIT, type IosPushActivity, type IosPushInstallation } from "./contract.js";
import { iosPushDestinationTags, sealIosPushRegistration, type PushBinding } from "./envelope.js";

// WorkOS can end an inactive session without sending a revocation or a provider expiry.
const IOS_PUSH_INACTIVITY_DAYS = 30;
export const IOS_PUSH_ELIGIBLE_SESSION = `s.client_kind='ios' AND s.status='active'
  AND isfinite(s.last_token_expires_at) AND s.last_token_expires_at>statement_timestamp()-interval '${IOS_PUSH_INACTIVITY_DAYS} days'
  AND (s.provider_session_expires_at IS NULL OR s.provider_session_expires_at>statement_timestamp())`;
const caller = `caller AS MATERIALIZED (
  SELECT s.user_id,s.provider,s.provider_session_id FROM auth_sessions s
  JOIN users u ON u.id=s.user_id AND u.auth_status='active' AND u.deleted_at IS NULL
  JOIN user_identities x ON x.provider=s.provider AND x.provider_sub=s.provider_sub AND x.user_id=s.user_id AND x.status='active'
  WHERE s.user_id=$1 AND s.provider=$2 AND s.provider_session_id=$3 AND s.provider_sub=$4 AND ${IOS_PUSH_ELIGIBLE_SESSION}
)`;
const parent = `parent AS MATERIALIZED (
  SELECT i.user_id,i.installation_id,i.apns_environment FROM ios_push_installations i JOIN caller USING(user_id,provider,provider_session_id)
  WHERE i.installation_id=$5
)`;
const stillLive = `EXISTS (SELECT 1 FROM auth_sessions s
  WHERE (s.user_id,s.provider,s.provider_session_id)=(o.user_id,o.provider,o.provider_session_id) AND ${IOS_PUSH_ELIGIBLE_SESSION})`;
const authorized = "EXISTS(SELECT 1 FROM caller) authorized";
const ownerChanged = `(i.provider,i.provider_session_id,i.bundle_id,i.apns_environment)
  IS DISTINCT FROM (EXCLUDED.provider,EXCLUDED.provider_session_id,EXCLUDED.bundle_id,EXCLUDED.apns_environment)`;

type RegistrationOwner = { pool: pg.Pool; user: AuthedUser; sessionId: string };
async function mutate(owner: RegistrationOwner, query: string, values: unknown[], destinationBuckets: number[] = []) {
  const { pool, user, sessionId } = owner;
  const { rows } = await withSystemTx(pool, tx => tx.query<{ authorized: boolean; bound?: boolean }>(query,
    [user.id, user.identity.provider, sessionId, user.identity.subject, ...values]), { iosPushRegistrationOwner: user.id, iosPushDestinationBuckets: destinationBuckets });
  if (!rows[0]?.authorized) throw new HttpError(401, "session_revoked", "This session is no longer active.");
  if (rows[0].bound === false) throw new HttpError(404, "not_found", "Installation not found.");
}

function binding(owner: RegistrationOwner, installationId: string, bundleId: PushBinding["bundleId"],
  environment: PushBinding["environment"], activityId: string | null): PushBinding {
  return { userId: owner.user.id, provider: owner.user.identity.provider, sessionId: owner.sessionId,
    installationId, bundleId, environment, activityId };
}

export async function registerInstallation(owner: RegistrationOwner, body: IosPushInstallation, keys: CloudAgentCredentialKeys) {
  const sealed = sealIosPushRegistration(body.deviceToken,
    binding(owner, body.installationId, body.bundleId, body.apnsEnvironment, null), keys);
  const destinations = iosPushDestinationTags(body, keys);
  // The no-op path never reaches INSERT or locks the existing tuple. ON CONFLICT ... WHERE alone would still lock it.
  await mutate(owner, `WITH ${caller}, changed AS MATERIALIZED (
    SELECT c.*, (i.provider,i.provider_session_id,i.bundle_id,i.apns_environment)
      IS DISTINCT FROM (c.provider,c.provider_session_id,$6::text,$7::text) AS clear_tokens
    FROM caller c LEFT JOIN ios_push_installations i ON i.user_id=c.user_id AND i.installation_id=$5
    WHERE i.installation_id IS NULL OR (i.provider,i.provider_session_id,i.bundle_id,i.apns_environment,i.app_version)
      IS DISTINCT FROM (c.provider,c.provider_session_id,$6::text,$7::text,$8::text)
      OR NOT(i.device_mac=ANY($11::bytea[]))
  ), displaced AS MATERIALIZED (
    SELECT i.user_id,i.installation_id FROM ios_push_installations i CROSS JOIN changed c
    WHERE i.destination_tags && $12::bytea[] AND (i.user_id,i.installation_id)<>(c.user_id,$5)
  ), others AS MATERIALIZED (
    SELECT o.installation_id,o.updated_at,${stillLive} live FROM ios_push_installations o
    JOIN changed c ON c.user_id=o.user_id WHERE o.installation_id<>$5 AND NOT EXISTS (
      SELECT 1 FROM displaced d WHERE (d.user_id,d.installation_id)=(o.user_id,o.installation_id))
  ), victims AS (
    SELECT user_id,installation_id FROM displaced UNION ALL
    SELECT $1::uuid,installation_id FROM others WHERE NOT live UNION ALL
    (SELECT $1::uuid,installation_id FROM others WHERE live ORDER BY updated_at DESC,installation_id DESC OFFSET ${IOS_PUSH_INSTALLATION_LIMIT - 1})
  ), locked AS MATERIALIZED (
    SELECT i.user_id,i.installation_id FROM ios_push_installations i
    JOIN (SELECT * FROM victims UNION ALL SELECT user_id,$5::uuid FROM changed) candidates USING(user_id,installation_id)
    ORDER BY i.user_id,i.installation_id FOR UPDATE OF i
  ), prune AS (
    DELETE FROM ios_push_installations i USING locked l WHERE (i.user_id,i.installation_id)=(l.user_id,l.installation_id)
      AND (i.user_id,i.installation_id)<>($1,$5) AND (i.user_id=$1 OR i.destination_tags && $12::bytea[])
    RETURNING 1
  ), clear_activities AS (
    DELETE FROM ios_push_activities a USING changed c, locked l WHERE c.clear_tokens
      AND (a.user_id,a.installation_id)=(c.user_id,$5) AND (a.user_id,a.installation_id)=(l.user_id,l.installation_id)
    RETURNING 1
  ), save AS (
    INSERT INTO ios_push_installations AS i (user_id,installation_id,provider,provider_session_id,bundle_id,apns_environment,app_version,device_box,device_mac,destination_tags)
    SELECT user_id,$5,provider,provider_session_id,$6,$7,$8,$9::jsonb,$10::bytea,$12::bytea[] FROM changed
    -- Finish transfers and child cleanup before replacing the binding or checking the unique destination index.
    WHERE (SELECT count(*) FROM prune) + (SELECT count(*) FROM clear_activities)>=0
    ON CONFLICT (user_id,installation_id) DO UPDATE SET provider=EXCLUDED.provider,provider_session_id=EXCLUDED.provider_session_id,
      bundle_id=EXCLUDED.bundle_id,apns_environment=EXCLUDED.apns_environment,app_version=EXCLUDED.app_version,
      device_box=EXCLUDED.device_box,device_mac=EXCLUDED.device_mac,destination_tags=EXCLUDED.destination_tags,updated_at=statement_timestamp(),
      push_to_start_box=CASE WHEN ${ownerChanged} THEN NULL ELSE i.push_to_start_box END
  ) SELECT ${authorized}`, [body.installationId, body.bundleId, body.apnsEnvironment, body.appVersion, sealed.box, sealed.mac, sealed.matches, destinations],
    destinations.map(tag => tag.readUInt16BE(0)));
}

export async function registerActivity(owner: RegistrationOwner, body: IosPushActivity, bundleId: PushBinding["bundleId"], keys: CloudAgentCredentialKeys) {
  // The activity wire body has no environment. Seal for both possible parent bindings so SQL can choose without a preliminary read.
  const seal = (environment: PushBinding["environment"]) => sealIosPushRegistration(body.token,
    binding(owner, body.installationId, bundleId, environment, body.activityId), keys);
  const sandbox = seal("sandbox"), production = seal("production");
  await mutate(owner, `WITH ${caller}, ${parent}, incoming AS (
    SELECT p.user_id,p.installation_id,p.apns_environment,
      CASE p.apns_environment WHEN 'sandbox' THEN $7::jsonb ELSE $10::jsonb END box,
      CASE p.apns_environment WHEN 'sandbox' THEN $8::bytea ELSE $11::bytea END mac,
      CASE p.apns_environment WHEN 'sandbox' THEN $9::bytea[] ELSE $12::bytea[] END matches
    FROM parent p
  ), changed AS MATERIALIZED (
    SELECT n.* FROM incoming n LEFT JOIN ios_push_activities a
      ON (a.user_id,a.installation_id,a.activity_id)=(n.user_id,n.installation_id,$6)
    WHERE a.activity_id IS NULL OR a.apns_environment<>n.apns_environment OR NOT(a.token_mac=ANY(n.matches))
  ), bound_change AS MATERIALIZED (
    -- A destination transfer by another owner may concurrently delete this parent. Only a material activity write needs a tuple lock.
    SELECT c.* FROM changed c JOIN ios_push_installations i USING(user_id,installation_id)
    WHERE i.provider=$2 AND i.provider_session_id=$3 FOR KEY SHARE OF i
  ), prune AS (
    DELETE FROM ios_push_installations o USING bound_change c WHERE o.user_id=c.user_id AND o.installation_id<>c.installation_id AND NOT ${stillLive}
  ), evict AS (
    DELETE FROM ios_push_activities a USING bound_change c WHERE (a.user_id,a.installation_id)=(c.user_id,c.installation_id)
      AND a.activity_id IN (SELECT old.activity_id FROM ios_push_activities old WHERE
        (old.user_id,old.installation_id)=(c.user_id,c.installation_id) AND old.activity_id<>$6
        ORDER BY old.updated_at DESC,old.activity_id DESC OFFSET ${IOS_PUSH_ACTIVITY_LIMIT - 1})
  ), save AS (
    INSERT INTO ios_push_activities(user_id,installation_id,activity_id,apns_environment,token_box,token_mac)
    SELECT user_id,installation_id,$6,apns_environment,box,mac FROM bound_change
    ON CONFLICT(user_id,installation_id,activity_id) DO UPDATE SET apns_environment=EXCLUDED.apns_environment,
      token_box=EXCLUDED.token_box,token_mac=EXCLUDED.token_mac,updated_at=statement_timestamp()
  ) SELECT ${authorized},(EXISTS(SELECT 1 FROM parent) AND (NOT EXISTS(SELECT 1 FROM changed) OR EXISTS(SELECT 1 FROM bound_change))) bound`,
  [body.installationId, body.activityId, sandbox.box, sandbox.mac, sandbox.matches, production.box, production.mac, production.matches]);
}

export function deleteInstallation(owner: RegistrationOwner, installationId: string) {
  return mutate(owner, `WITH ${caller}, removed AS (
    DELETE FROM ios_push_installations i USING caller c
    WHERE (i.user_id,i.provider,i.provider_session_id)=(c.user_id,c.provider,c.provider_session_id) AND i.installation_id=$5
  ) SELECT ${authorized}`, [installationId]);
}

export function deleteActivity(owner: RegistrationOwner, installationId: string, activityId: string) {
  return mutate(owner, `WITH ${caller}, ${parent}, removed AS (
    DELETE FROM ios_push_activities a USING parent p
    WHERE (a.user_id,a.installation_id)=(p.user_id,p.installation_id) AND a.activity_id=$6
  ) SELECT ${authorized},EXISTS(SELECT 1 FROM parent) bound`, [installationId, activityId]);
}
