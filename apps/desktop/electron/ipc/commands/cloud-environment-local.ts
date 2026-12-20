import { z } from "zod";
import {
  CLOUD_ENVIRONMENT_LIMITS,
  CLOUD_ENVIRONMENT_ERRORS,
  CloudEnvironmentMetadataSchema,
  CloudEnvironmentPatchSchema,
  CloudEnvironmentRepositoryIdSchema,
} from "@zeros/protocol/cloud-v2-relay";
import { getSecret } from "../../secret-store";
import { controlPlaneBaseUrl } from "../../workos-desktop-account";
import { controlPlaneFetch } from "../../control-plane-fetch";
import { mainCloudRequestCensus } from "../../cloud-request-census";
import { getValidSessionForMain } from "./auth-session";
import type { CommandHandler } from "../router";
import { channel } from "../../../src/engine/runtime";
import { cloudWorkspaceChannelEnabled } from "../../../shared/cloud-workspace-channel";

// The renderer's Local environment vault (env-vault.ts); this account name is persisted.
const USER_VAULT = "envvault::user";
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LOCALHOST = /\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])\b/i;
const bytes = (value: string) => Buffer.byteLength(value, "utf8");

function userVault(): Record<string, string> {
  const raw = getSecret(USER_VAULT);
  if (raw === null) return {};
  let vars: unknown;
  try { vars = (JSON.parse(raw) as { vars?: unknown } | null)?.vars; } catch { throw new Error("unreadable"); }
  if (typeof vars !== "object" || vars === null || Array.isArray(vars)) throw new Error("unreadable");
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(vars)) if (NAME.test(name) && typeof value === "string") out[name] = value;
  return out;
}

export interface LocalVariableSummary { name: string; tooLarge: boolean; pointsToThisMac: boolean }

/** Names of this Mac's Local variables with what the cloud editor needs to
 * explain them. Values stay in main. */
export function summarizeLocalVariables(vars: Readonly<Record<string, string>>): LocalVariableSummary[] {
  return Object.entries(vars).map(([name, value]) => ({
    name, tooLarge: bytes(value) > CLOUD_ENVIRONMENT_LIMITS.valueBytes, pointsToThisMac: LOCALHOST.test(value),
  }));
}

const copySchema = z.object({
  organizationId: z.string().uuid(),
  repositoryId: CloudEnvironmentRepositoryIdSchema,
  repository: z.string().max(200).regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  expectedRevision: z.number().int().nonnegative().safe(),
  operationId: z.string().uuid(),
  names: z.array(z.string().regex(NAME).max(CLOUD_ENVIRONMENT_LIMITS.nameBytes)).min(1).max(CLOUD_ENVIRONMENT_LIMITS.variables),
}).strict();
const requestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("list") }).strict(),
  copySchema.extend({ action: z.literal("copy") }).strict(),
]);
const knownCodes = new Set<string>([...CLOUD_ENVIRONMENT_ERRORS, "cloud_environment_changed"]);

export type CloudEnvironmentLocalResult =
  | { ok: true; variables: LocalVariableSummary[] }
  | { ok: true; environment: z.infer<typeof CloudEnvironmentMetadataSchema> }
  | { ok: false; code: string };

/** Copies chosen Local variables into one repository's cloud defaults with a
 * single write. Values go from the secret store straight to the control plane,
 * never to the renderer; failures report only a closed error code. */
export const cloudEnvironmentLocal: CommandHandler = async (args): Promise<CloudEnvironmentLocalResult> => {
  if (!cloudWorkspaceChannelEnabled(channel()))
    throw new Error("Cloud workspaces are not available in this release channel.");
  const request = requestSchema.safeParse(args);
  if (!request.success) throw new Error("Invalid cloud environment request.");
  let vars: Record<string, string>;
  try { vars = userVault(); } catch { return { ok: false, code: "local_environment_unreadable" }; }
  if (request.data.action === "list") return { ok: true, variables: summarizeLocalVariables(vars) };
  const { organizationId, repositoryId, repository, expectedRevision, operationId, names } = request.data;
  const variables: Record<string, string> = {};
  for (const name of new Set(names)) {
    if (!Object.hasOwn(vars, name)) return { ok: false, code: "local_environment_changed" };
    variables[name] = vars[name]!;
  }
  const patch = CloudEnvironmentPatchSchema.safeParse({ expectedRevision, variables });
  if (!patch.success) {
    const code = patch.error.issues[0]?.message;
    return { ok: false, code: code && knownCodes.has(code) ? code : "cloud_environment_invalid" };
  }
  const session = await getValidSessionForMain();
  if (!session) return { ok: false, code: "signed_out" };
  mainCloudRequestCensus.route("environment_copy");
  try {
    const response = await controlPlaneFetch(
      `${controlPlaneBaseUrl()}/v1/cloud-v2/organizations/${organizationId}/environment/${repositoryId}?repository=${encodeURIComponent(repository)}`,
      {
        method: "PATCH",
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
        headers: {
          authorization: `Bearer ${session.accessToken}`,
          "content-type": "application/json",
          "Idempotency-Key": operationId,
        },
        body: JSON.stringify(patch.data),
      },
    );
    const text = await response.text();
    if (text.length > 64 * 1024) return { ok: false, code: "unavailable" };
    const body = JSON.parse(text) as unknown;
    if (!response.ok) {
      const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
      return { ok: false, code: typeof code === "string" && knownCodes.has(code) ? code : "unavailable" };
    }
    const environment = z.object({ environment: CloudEnvironmentMetadataSchema }).strict().parse(body).environment;
    if (environment.repositoryId !== repositoryId) return { ok: false, code: "unavailable" };
    return { ok: true, environment };
  } catch {
    // Never relay transport errors: they can echo request details.
    return { ok: false, code: "unavailable" };
  }
};
