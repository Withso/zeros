import { ORGANIZATION_PLANS, PLAN_IDS } from "./plans.js";

// Transaction-local only: a pooled backend must not lend this protocol marker
// to an older replica. It is compatibility metadata, not user authorization.
const protocol = "set_config('app.cloud_execution_protocol', '1', true)";
export const PROTOCOL_DATABASE_CONTEXT = `SELECT ${protocol}`;
export const SYSTEM_DATABASE_CONTEXT = `SELECT set_config('app.system', 'on', true), ${protocol}`;
export const USER_DATABASE_CONTEXT = `SELECT set_config('app.user_id', $1, true), ${protocol}`;

/** Lowercase canonical UUIDs only: hex digits and hyphens, nothing a SQL literal could escape from. */
export const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A configured user context with its `$1` replaced by the user ID as a literal, for a simple-protocol batch. */
export function userContextWithLiteral(context: string, userId: string): string {
  if (!CANONICAL_UUID.test(userId) || context.split("$1").length !== 2) throw new Error("user_context_literal_invalid");
  return context.replace("$1", `'${userId}'`);
}
const pushLocks = `, (SELECT count(pg_advisory_xact_lock(scope, bucket))
  FROM (SELECT 614289 scope, hashtext($owner) bucket UNION ALL SELECT 614290, unnest($destinations::int[]) ORDER BY 1,2) locks) /*lock_purpose='ios-push-registration'*/`;

/** Recognize only the exact context statements generated here when measuring business statements. */
export function parameterizedUserContext(text: string): string {
  const context = text.replace(/set_config\('app\.user_id', '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', true\)/, "set_config('app.user_id', $1, true)");
  if (!context.endsWith("/*lock_purpose='ios-push-registration'*/")) return context;
  const normalized = context.replace(/hashtext\('[0-9a-f-]{36}'\)/, "hashtext($owner)")
    .replace(/unnest\(ARRAY\[[0-9,]*\]::int\[\]\)/, "unnest($destinations::int[])");
  return normalized.endsWith(pushLocks) ? normalized.slice(0, -pushLocks.length) : context;
}

export function iosPushRegistrationContext(context: string, owner: string, destinations: readonly number[] = []): string {
  if (!CANONICAL_UUID.test(owner) || !destinations.every(n => Number.isInteger(n) && n >= 0 && n <= 65535))
    throw new Error("invalid_push_registration_lock");
  // The aggregate consumes the sorted rows: the owner followed by distinct destination buckets, in the same order on every replica.
  const buckets = [...new Set(destinations)].join(",");
  return context + pushLocks.replace("$owner", `'${owner}'`).replace("$destinations", `ARRAY[${buckets}]`);
}

const ownership = new WeakSet<object>();
export function readCloudTeamOwnership(value: string | undefined): boolean {
  const flag = value?.trim();
  if (flag && flag !== "0" && flag !== "1") throw new Error("Invalid environment: ZEROS_CLOUD_TEAM_OWNERSHIP must be 0 or 1");
  return flag === "1";
}
export function configureCloudTeamOwnership(pool: object, enabled: boolean) {
  if (enabled) ownership.add(pool); else ownership.delete(pool);
}
export function cloudTeamOwnershipEnabled(pool: object): boolean { return ownership.has(pool); }
function ownershipDatabaseContext(context: string, enabled: boolean): string {
  // This is the channel's write switch, not an RLS or client protocol marker.
  // Explicit zero prevents an inherited connection setting from enabling it.
  return `${context}, set_config('app.cloud_team_ownership', '${enabled ? "1" : "0"}', true)`;
}

const personal = new WeakSet<object>();
/** CLOUD_V2_PERSONAL_CLOUD_ENABLED: offer Cloud in Personal organizations.
 * Effective access also requires a qualifying plan or the owner's Pro. Off unless a process configures it at boot. */
export function configureCloudPersonal(pool: object, enabled: boolean) {
  if (enabled) personal.add(pool); else personal.delete(pool);
}
function personalDatabaseContext(context: string, enabled: boolean): string {
  // The channel's switch, read by cloud_organization_enabled. Explicit zero, like
  // ownership: an inherited connection setting never turns it on.
  return `${context}, set_config('app.cloud_personal', '${enabled ? "1" : "0"}', true)`;
}

export function readOrganizationPlans(value: string | undefined): boolean {
  const flag = value?.trim();
  if (flag && flag !== "true" && flag !== "false") throw new Error("Invalid environment: ORGANIZATION_PLANS_ENABLED must be true or false");
  return flag === "true";
}

const organizationPlans = new WeakMap<object, boolean>();
export function configureOrganizationPlans(pool: object, enabled: boolean) {
  organizationPlans.set(pool, enabled);
}
export function organizationPlansEnabled(pool: object): boolean {
  return organizationPlans.get(pool) === true;
}

// The account and staff operators also run from release, preview and rehearsal commands.
// Apply the switch here so an independently opened pool cannot omit it on a benefit write.
export function operatorDatabaseContext(pool: object): string {
  if (!organizationPlans.has(pool)) configureOrganizationPlans(pool, readOrganizationPlans(process.env.ORGANIZATION_PLANS_ENABLED));
  return configuredDatabaseContext(pool, SYSTEM_DATABASE_CONTEXT);
}

// Simple-protocol batches can only contain this server-owned catalogue or an explicit empty setting.
const planSettings = JSON.stringify(Object.fromEntries(PLAN_IDS.map(id => {
  const plan = ORGANIZATION_PLANS[id];
  return [id, { members: plan.members, cloud: plan.cloudMinutesPerMonth !== 0 }];
}))).replaceAll("'", "''");
function planDatabaseContext(context: string, enabled: boolean) {
  // set_config returns what it sets; every transaction would carry the catalogue back.
  return `${context}, set_config('app.organization_plans', '${enabled ? planSettings : ""}', true) IS NOT NULL`;
}

const paused = new WeakSet<object>();
/** REMOTE_MACHINES_ENABLED=paused: this process's own half of remote_access_paused() (0361). */
export function configureRemoteAccessPaused(pool: object, enabled: boolean) {
  if (enabled) paused.add(pool); else paused.delete(pool);
}
const pausedDatabaseContext = (context: string) => `${context}, set_config('app.remote_access_paused', '1', true)`;

const open = new WeakSet<object>();
/** REMOTE_MACHINES_FOR=everyone: read by MAY_CONNECT (remote-hosts/staff.ts). */
export function configureRemoteAccessOpen(pool: object, enabled: boolean) {
  if (enabled) open.add(pool); else open.delete(pool);
}
export function remoteAccessOpen(pool: object): boolean { return open.has(pool); }
const openDatabaseContext = (context: string) => `${context}, set_config('app.remote_access_open', '1', true)`;
export const DATABASE_CONTEXT_STATEMENTS: ReadonlySet<string> = new Set(
  [SYSTEM_DATABASE_CONTEXT, USER_DATABASE_CONTEXT, PROTOCOL_DATABASE_CONTEXT].flatMap(context =>
    [context, ownershipDatabaseContext(context, false), ownershipDatabaseContext(context, true),
      ...[false, true].flatMap(owned => [false, true].flatMap(enabled => {
        const configured = personalDatabaseContext(ownershipDatabaseContext(context, owned), enabled);
        return [false, true].flatMap(plans => {
          const settings = planDatabaseContext(configured, plans);
          return [settings, openDatabaseContext(settings)].flatMap(text => [text, pausedDatabaseContext(text)]);
        });
      }))]));
export function configuredDatabaseContext(pool: object, context: string): string {
  const owned = personalDatabaseContext(ownershipDatabaseContext(context, ownership.has(pool)), personal.has(pool));
  const settings = planDatabaseContext(owned, organizationPlansEnabled(pool));
  const configured = open.has(pool) ? openDatabaseContext(settings) : settings;
  return paused.has(pool) ? pausedDatabaseContext(configured) : configured;
}
