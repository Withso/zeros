import { z } from "zod";

export const browserSubscriptionProviderSchema = z.enum([
  "claude",
  "codex",
  "cursor",
]);
export type BrowserSubscriptionProvider = z.infer<
  typeof browserSubscriptionProviderSchema
>;

const attemptIdSchema = z.string().uuid();
export const subscriptionAccountSchema = z
  .object({
    id: z.string().uuid(),
    deviceAccount: z.boolean().optional(),
    state: z.enum(["connected", "disconnected", "expired"]),
    email: z.string().max(320).optional(),
    plan: z.string().max(100).optional(),
    organization: z.string().max(320).optional(),
    expiresAtMs: z.number().finite().positive().optional(),
  })
  .strict();
export type SavedSubscriptionAccount = z.infer<
  typeof subscriptionAccountSchema
>;

/** Check against the selected native account before the provider request and again before accepting its reply. */
export const providerUsageRequestSchema = z
  .object({
    provider: browserSubscriptionProviderSchema,
    action: z.literal("usage"),
    method: z.enum(["account", "cli"]),
    accountId: z.string().uuid().optional(),
    identity: z.string().max(2048).optional(),
  })
  .strict();
export type ProviderUsageRequest = z.infer<typeof providerUsageRequestSchema>;
/** Set only by the engine's provider projection beside the selected
 *  login's credential; never accepted from a renderer or repository. */
export const CURSOR_TEAM_ENV_VAR = "ZEROS_CURSOR_TEAM_ID";

/** Cursor's numeric team id (the CLI's `authInfo.activeTeamId`). */
export const cursorTeamIdSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const cursorTeamSchema = z.object({ id: cursorTeamIdSchema, name: z.string().min(1).max(320) }).strict();
export type CursorTeam = z.infer<typeof cursorTeamSchema>;

export const providerUsageSnapshotSchema = z
  .object({
    provider: browserSubscriptionProviderSchema,
    method: z.enum(["account", "cli"]),
    accountId: z.string().uuid().optional(),
    identity: z.string().max(2048).optional(),
    plan: z.string().max(100).optional(),
    organization: z.string().max(320).optional(),
    /** Cursor teams the login belongs to (a Team plan), and the team its
     *  usage and Local runs apply to. */
    teams: z.array(cursorTeamSchema).max(32).optional(),
    teamId: cursorTeamIdSchema.optional(),
    windows: z
      .array(
        z
          .object({
            id: z.enum(["five-hour", "weekly", "cursor", "third-party"]),
            usedPercent: z.number().finite().min(0).max(100),
            resetsAt: z.number().finite().positive().optional(),
          })
          .strict(),
      )
      .max(4),
    fetchedAt: z.number().finite().nonnegative(),
  })
  .strict();
export type ProviderUsageSnapshot = z.infer<typeof providerUsageSnapshotSchema>;

/** Matches the existing durable usage key; absent identity cannot own CLI data. */
export function providerUsageIdentity(account: {
  email?: string;
  organization?: string;
}): string | undefined {
  return account.email
    ? JSON.stringify([account.email, account.organization ?? null])
    : undefined;
}
/** Local native auth only: no renderer-supplied executable, URL, environment,
 * workspace path, or provider credential crosses this command boundary. */
export const providerSubscriptionActionSchema = z.discriminatedUnion("action", [
  providerUsageRequestSchema,
  z
    .object({
      provider: browserSubscriptionProviderSchema,
      action: z.literal("status"),
    })
    .strict(),
  z
    .object({
      provider: browserSubscriptionProviderSchema,
      action: z.literal("connect"),
      accountId: z.string().uuid().optional(),
    })
    .strict(),
  z
    .object({
      provider: browserSubscriptionProviderSchema,
      action: z.literal("cancel"),
      attemptId: attemptIdSchema,
    })
    .strict(),
  z
    .object({
      provider: z.literal("claude"),
      action: z.literal("submit-code"),
      attemptId: attemptIdSchema,
      code: z
        .string()
        .trim()
        .min(1)
        .max(4096)
        .regex(/^[A-Za-z0-9_\-.#]+$/),
    })
    .strict(),
  z
    .object({
      provider: browserSubscriptionProviderSchema,
      action: z.enum(["select-account", "remove-account"]),
      accountId: z.string().uuid(),
    })
    .strict(),
  // Null returns the login to its ambient team.
  z
    .object({
      provider: z.literal("cursor"),
      action: z.literal("select-team"),
      accountId: z.string().uuid(),
      teamId: cursorTeamIdSchema.nullable(),
    })
    .strict(),
  z
    .object({
      provider: browserSubscriptionProviderSchema,
      action: z.literal("select-method"),
      method: z.enum(["account", "cli", "apiKey"]),
    })
    .strict(),
]);
export type ProviderSubscriptionAction = z.infer<
  typeof providerSubscriptionActionSchema
>;
export const providerSubscriptionStatusSchema = z
  .object({
    provider: browserSubscriptionProviderSchema,
    state: z.enum(["connected", "disconnected", "expired", "connecting"]),
    revision: z.number().int().nonnegative(),
    attemptId: attemptIdSchema.optional(),
    canSubmitCode: z.boolean().optional(),
    email: z.string().max(320).optional(),
    plan: z.string().max(100).optional(),
    organization: z.string().max(320).optional(),
    expiresAtMs: z.number().finite().positive().optional(),
    error: z.string().max(500).optional(),
    /** The provider's own short reason, with links and tokens removed. */
    errorReason: z.string().max(200).optional(),
    accounts: z.array(subscriptionAccountSchema).max(20).optional(),
    activeAccountId: z.string().uuid().optional(),
    method: z.enum(["account", "cli", "apiKey"]).optional(),
  })
  .strict();
export type ProviderSubscriptionStatus = z.infer<
  typeof providerSubscriptionStatusSchema
>;

/** Cloud browser ceremonies expose metadata and a short-lived public device
 * code only. Provider tokens and native cache files stay in Electron main. */
export const cloudProviderAuthActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("connect"), attemptId: attemptIdSchema,
    organizationId: z.string().uuid(), provider: z.enum(["codex", "cursor"]), displayName: z.string().trim().min(1).max(80) }).strict(),
  z.object({ action: z.enum(["status", "cancel"]), attemptId: attemptIdSchema }).strict(),
]);
export type CloudProviderAuthAction = z.infer<typeof cloudProviderAuthActionSchema>;
export const cloudProviderCredentialMetadataSchema = z.object({
  id: z.string().uuid(), kind: z.string().max(64), displayName: z.string().max(80), revision: z.number().int().positive(), revoked: z.boolean(),
  connectionMethod: z.enum(["api", "account"]).optional(),
});
export const cloudProviderAuthStatusSchema = z.object({
  attemptId: attemptIdSchema, organizationId: z.string().uuid(), provider: z.enum(["codex", "cursor"]),
  state: z.enum(["connecting", "connected", "failed", "canceled"]),
  deviceCode: z.object({ verificationUrl: z.literal("https://auth.openai.com/codex/device"), userCode: z.string().regex(/^[A-Z0-9-]{4,32}$/) }).strict().optional(),
  credential: cloudProviderCredentialMetadataSchema.optional(),
  error: z.string().max(256).optional(),
}).strict();
export type CloudProviderAuthStatus = z.infer<typeof cloudProviderAuthStatusSchema>;
/** Saves this Mac's stored API key as a cloud credential. Electron main reads
 * the key and sends it; the renderer passes only identifiers. */
export const cloudProviderMacKeyImportSchema = z.object({
  organizationId: z.string().uuid(), provider: browserSubscriptionProviderSchema,
  credentialId: z.string().uuid(), operationId: z.string().uuid(), displayName: z.string().trim().min(1).max(80),
}).strict();
export type CloudProviderMacKeyImport = z.infer<typeof cloudProviderMacKeyImportSchema>;

export const cursorSubscriptionActionSchema = z
  .object({
    action: z.enum(["status", "connect", "cancel", "disconnect"]),
  })
  .strict();
export interface CursorSubscriptionStatus {
  state: "connected" | "disconnected" | "expired" | "connecting";
  email?: string;
  expiresAtMs?: number;
}

/** Private host→engine message only. Never a renderer/relay message. */
const credentialSchema = z.object({
  apiKey: z.string().min(1).max(32_768),
  expiresAtMs: z.number().finite().positive().optional(),
  email: z.string().max(320).optional(),
});
const acpId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/).refine(id => !["constructor", "prototype", "__proto__"].includes(id));
export const acpCredentialSnapshotSchema = z.object({
  method: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/),
  accountId: z.string().min(1).max(256).optional(),
  revision: z.string().uuid(),
  keys: z.record(acpId, z.string().min(1).max(32768)),
}).strict();
export type AcpCredentialSnapshot = z.infer<typeof acpCredentialSnapshotSchema>;
export const acpCredentialSetSchema = z.record(acpId, acpCredentialSnapshotSchema);
export const providerCredentialsSchema = z
  .object({
    claude: credentialSchema.nullable(),
    codex: credentialSchema.nullable(),
    cursor: credentialSchema.nullable(),
    cursorSubscription: credentialSchema.nullable(),
    acp: acpCredentialSetSchema.optional(),
    acpUnavailable: z.union([z.literal(true), z.array(acpId)]).optional(),
    // Carry device-owned auth selection into new checkouts before renderer preferences exist.
    authMethods: z
      .object({
        claude: z.enum(["account", "cli", "apiKey"]).optional(),
        codex: z.enum(["account", "cli", "apiKey"]).optional(),
        cursor: z.enum(["account", "apiKey"]).optional(),
      })
      .strict()
      .optional(),
    // Main-selected profiles only; never accepted from renderer spawn options.
    accountProfiles: z
      .object({
        claude: z
          .object({
            id: z.string().uuid(),
            revision: z.number().int().nonnegative().optional(),
            configDir: z.string().min(1).max(4096).optional(),
            state: z.enum(["connected", "disconnected", "expired"]),
          })
          .nullable(),
        codex: z
          .object({
            id: z.string().uuid(),
            revision: z.number().int().nonnegative().optional(),
            configDir: z.string().min(1).max(4096).optional(),
            state: z.enum(["connected", "disconnected", "expired"]),
          })
          .nullable(),
        cursor: z
          .object({
            id: z.string().uuid(),
            revision: z.number().int().nonnegative().optional(),
            state: z.enum(["connected", "disconnected", "expired"]),
            /** The team this login's runs and model list apply to. */
            teamId: cursorTeamIdSchema.optional(),
          })
          .nullable(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type ProviderCredentials = z.infer<typeof providerCredentialsSchema>;

/** One malformed ACP record must not invalidate independent provider accounts. */
export function projectAcpCredentialRecords(raw: unknown): Pick<ProviderCredentials, "acp" | "acpUnavailable"> {
  if (raw == null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) return { acpUnavailable: true };
  const acp: Record<string, AcpCredentialSnapshot> = {};
  const unavailable: string[] = [];
  for (const [id, record] of Object.entries(raw)) {
    if (!acpId.safeParse(id).success) continue;
    const parsed = acpCredentialSnapshotSchema.safeParse(record);
    if (parsed.success) acp[id] = parsed.data;
    else unavailable.push(id);
  }
  return { ...(Object.keys(acp).length ? { acp } : {}), ...(unavailable.length ? { acpUnavailable: unavailable } : {}) };
}
