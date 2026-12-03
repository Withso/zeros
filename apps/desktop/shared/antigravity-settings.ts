import { z } from "zod";

export const ANTIGRAVITY_SETTINGS_RELATIVE_PATH = ".gemini/antigravity-cli/settings.json";

export const antigravityMethodSchema = z.enum(["google", "cli", "apiKey"]);
export type AntigravityMethod = z.infer<typeof antigravityMethodSchema>;

export const antigravitySettingsRequest = z.discriminatedUnion("action", [
  z.object({ action: z.literal("status"), includeAccountQuota: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("select"), method: antigravityMethodSchema }).strict(),
  z.object({ action: z.literal("saveKey"), key: z.string().trim().min(1).max(32_768).regex(/^[^\s\p{Cc}]+$/u).nullable() }).strict(),
  z.object({ action: z.literal("submitCode"), attemptId: z.uuid(), code: z.string().trim().min(1).max(4096).regex(/^[\w./+~=-]+$/) }).strict(),
  z.object({ action: z.literal("cancelLogin"), attemptId: z.uuid() }).strict(),
  z.object({ action: z.enum(["install", "login", "reveal", "settings", "docs", "upgrade", "resetConnection"]) }).strict(),
]);

export type AntigravitySettingsRequest = z.infer<typeof antigravitySettingsRequest>;

export interface AntigravityLoginAttempt {
  attemptId: string;
}

export interface AntigravitySettingsSnapshot {
  method: AntigravityMethod | null;
  keyConfigured: boolean;
  credentialRecovery?: true;
  executablePath: string;
  version: string | null;
  installAvailable: boolean;
  status: "connected" | "disconnected" | "unavailable";
  plan?: string;
  upgrade?: boolean;
  limits: { label: string; usedPercent: number; resetsAt?: number }[];
  accountError?: string;
  usageError?: string;
  runtimeError?: string;
  runtimeWarning?: string;
}
