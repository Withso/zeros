import { z } from "zod";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const region = z.string().regex(/^[a-z][a-z0-9-]{1,62}$/);
const name = z.string().trim().min(1).max(100);
export const providerEnvKey = z
  .string()
  .regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/);
const baseUrl = z
  .string()
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        ["https:", "http:"].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash
      );
    } catch {
      return false;
    }
  });
export const codexProviderCommand = z.discriminatedUnion("op", [
  z.object({ op: z.literal("list") }).strict(),
  z.object({ op: z.literal("default"), id }).strict(),
  z.object({ op: z.literal("remove"), id }).strict(),
  z
    .object({
      op: z.literal("gateway"),
      makeDefault: z.boolean().optional(),
      id: id.optional(),
      name,
      baseUrl,
      envKey: providerEnvKey.optional(),
      preserveAuth: z.literal(true).optional(),
    })
    .strict(),
  z.object({ op: z.literal("aws") }).strict(),
  z
    .object({
      op: z.literal("bedrock"),
      makeDefault: z.boolean().optional(),
      id: z.enum(["amazon-bedrock", "amazon-bedrock-runtime"]),
      region,
      profile: z
        .string()
        .regex(/^[\w +=,.@-]{1,128}$/)
        .optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal("vertex"),
      makeDefault: z.boolean().optional(),
      projectId: z.string().regex(/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/),
      location: region,
      credentialFile: z.string().startsWith("/").max(4096).optional(),
    })
    .strict(),
  z.object({ op: z.literal("deviceReady"), id }).strict(),
  z.object({ op: z.literal("deviceStart"), id }).strict(),
  z
    .object({ op: z.literal("deviceStatus"), ticket: z.string().uuid() })
    .strict(),
  z
    .object({ op: z.literal("deviceCancel"), ticket: z.string().uuid() })
    .strict(),
]);
export type CodexProviderCommand = z.infer<typeof codexProviderCommand>;
export type CodexProvider = {
  id: string;
  name: string;
  canEdit: boolean;
  baseUrl: string | null;
} & (
  | { kind: "openai" }
  | {
      kind: "customGateway";
      auth: "none" | "environmentVariable" | "externallyConfigured";
      envKey?: string;
    }
  | { kind: "bedrock"; region?: string; profile?: string }
  | {
      kind: "gcp";
      projectId?: string;
      location?: string;
      credentialFile?: string;
    }
);
export type ProviderInventory = {
  supported: boolean;
  providers: CodexProvider[];
  defaultId: string;
  canChangeDefault: boolean;
};
export type ProviderDevice = {
  ticket: string;
  userCode: string;
  verificationUrl: string;
};
export type ProviderSaveWarning = "default" | "govCloud" | "govCloudCheck";
export type ProviderResult =
  | ProviderInventory
  | { ok: true; warning?: ProviderSaveWarning }
  | { profiles: string[]; govCloudWarning: boolean }
  | { deviceReady: boolean }
  | ProviderDevice
  | { status: "waiting" | "succeeded" | "failed" };
