import { z } from "zod";
import { CloudAgentConnectionHealthSchema } from "@zeros/protocol";
import { CloudAgentProviderSchema } from "@zeros/protocol/agent-providers";
import { cloudProviderCredentialMetadataSchema } from "@zeros/protocol/provider-auth";
import { cloudAccountRequest } from "../../platform/cloud-workspaces";
import { nativeInvoke } from "../../platform/runtime";
import { hasSecret, SECRET_ACCOUNTS } from "../../platform/secrets";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { cloudCredentialRemovalTargetSchema } from "./cloud-credential-removal";

const credential = z.object({
  id: z.string().uuid(),
  kind: z.string(),
  displayName: z.string(),
  revision: z.number().int().positive(),
  revoked: z.boolean(),
  connectionMethod: z.enum(["api", "account"]).optional(),
});
export type CloudProviderCredential = z.infer<typeof credential>;
export function cloudOrganizationCredentialRemovalTarget(organizationId: string, credential: Pick<CloudProviderCredential, "id" | "revision">) {
  return cloudCredentialRemovalTargetSchema.parse({ kind: "remove-organization-credential", organizationId,
    credentialId: credential.id, expectedCredentialRevision: credential.revision });
}
export function cloudProviderDisconnectTarget(organizationId: string, provider: string, connection: { revision: number }) {
  return cloudCredentialRemovalTargetSchema.parse({ kind: "disconnect-provider", organizationId, provider,
    expectedConnectionRevision: connection.revision });
}
export const cloudProviderCredentialsCache = new KeyedAsyncCache<
  CloudProviderCredential[]
>(16);
const organizationConnections = z.object({
  credentials: z.array(credential).max(100),
  connections: z
    .array(
      z.object({
        provider: CloudAgentProviderSchema,
        revision: z.number().int().positive(),
        credentialId: z.string().uuid().nullable(),
        models: z.array(z.string()).max(32),
        allModels: z.boolean().optional(),
        connected: z.boolean(),
        health: CloudAgentConnectionHealthSchema.optional(),
      }),
    )
    .max(3),
});
export const cloudOrganizationConnectionsCache = new KeyedAsyncCache<
  z.infer<typeof organizationConnections>
>(32);
export function clearCloudProviderConnections(): void {
  for (const key of cloudProviderCredentialsCache.keys())
    cloudProviderCredentialsCache.forget(key);
  for (const key of cloudOrganizationConnectionsCache.keys())
    cloudOrganizationConnectionsCache.forget(key);
}
export function saveCloudProviderCredential(input: {
  id: string;
  operationId: string;
  displayName: string;
  agentId: string;
  token: string;
  setupToken: boolean;
  organizationId?: string;
}) {
  if (
    !CloudAgentProviderSchema.safeParse(input.agentId).success ||
    (input.setupToken && input.agentId !== "claude")
  )
    throw new Error("Unsupported cloud credential type");
  const material = input.setupToken
    ? { kind: "claude-setup-token", accessToken: input.token }
    : { kind: `${input.agentId}-api-key`, apiKey: input.token };
  return cloudAccountRequest(
    `/v1/cloud-agent-credentials/${z.string().uuid().parse(input.id)}`,
    z.object({ credential }),
    {
      method: "PUT",
      idempotencyKey: input.operationId,
      body: {
        operationId: input.operationId,
        expectedRevision: 0,
        displayName: input.displayName,
        material,
        ...(input.organizationId
          ? { organizationId: z.string().uuid().parse(input.organizationId) }
          : {}),
      },
    },
  );
}

const MAC_API_KEY_ACCOUNT: Record<string, string> = {
  claude: SECRET_ACCOUNTS.ANTHROPIC_API_KEY,
  codex: SECRET_ACCOUNTS.OPENAI_API_KEY,
  cursor: SECRET_ACCOUNTS.CURSOR_API_KEY,
};
/** Presence only: the key is never decrypted into the renderer. */
export async function hasMacApiKey(agentId: string): Promise<boolean> {
  const account = MAC_API_KEY_ACCOUNT[agentId];
  return account ? hasSecret(account).catch(() => false) : false;
}
/** Electron main reads this Mac's saved API key and saves it as a cloud credential. */
export async function importMacApiKeyToCloud(input: {
  organizationId: string;
  agentId: string;
  id: string;
  operationId: string;
  displayName: string;
}): Promise<CloudProviderCredential> {
  const raw = await nativeInvoke("cloud_provider_import_mac_key", {
    organizationId: input.organizationId,
    provider: input.agentId,
    credentialId: input.id,
    operationId: input.operationId,
    displayName: input.displayName,
  });
  return cloudProviderCredentialMetadataSchema.parse(raw);
}

/** The first free default name, so several default-named accounts stay distinct. */
export function defaultCloudAccountName(base: string, existing: readonly Pick<CloudProviderCredential, "displayName">[]): string {
  const taken = new Set(existing.map(row => row.displayName));
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) if (!taken.has(`${base} ${n}`)) return `${base} ${n}`;
}

const organizationPath = (organizationId: string) =>
  `/v1/organizations/${z.string().uuid().parse(organizationId)}/agent-connections`;
export const readCloudOrganizationConnections = (organizationId: string) =>
  cloudAccountRequest(
    organizationPath(organizationId),
    organizationConnections,
  );
export function selectCloudOrganizationCredential(
  organizationId: string,
  provider: string,
  input: {
    expectedRevision: number;
    credentialId: string | null;
    credentialRevision?: number;
    models?: string[];
    allModels?: boolean;
    /** Compatibility field for older control planes; current ones ignore it. */
    consent?: "zeros-managed";
  },
) {
  return cloudAccountRequest(
    `${organizationPath(organizationId)}/${CloudAgentProviderSchema.parse(provider)}`,
    z.object({ revision: z.number().int().positive() }),
    { method: "PUT", body: input, idempotencyKey: crypto.randomUUID() },
  );
}
export const removeCloudOrganizationCredential = (
  organizationId: string,
  credentialId: string,
) =>
  cloudAccountRequest(
    `${organizationPath(organizationId)}/accounts/${z.string().uuid().parse(credentialId)}`,
    z.object({ removed: z.boolean() }),
    { method: "DELETE", body: {}, idempotencyKey: crypto.randomUUID() },
  );
