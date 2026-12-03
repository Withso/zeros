import { z } from "zod";
import catalog from "./generated/opencode-providers.json";

export const OPEN_CODE_MINIMUM_VERSION = "2.0.0";

export const openCodeProviders: readonly { id: string; label: string; popular?: boolean }[] = catalog.providers;
const providerIds = new Set(openCodeProviders.map(provider => provider.id));
export const openCodeKeyId = z.string().refine(id => providerIds.has(id));
export const openCodeApiKey = z.string().trim().min(1).max(32768).regex(/^[^\r\n\0]+$/);

/** Per-launch, renderer-owned selection metadata consumed before spawning OpenCode. */
export const OPEN_CODE_SELECTED_MODELS_ENV = "ZEROS_OPENCODE_SELECTED_MODELS";
export const openCodeModelIds = z.array(z.string().min(1).max(512)).max(2048);
export function readOpenCodeSelectedModels(env?: Readonly<Record<string, string>>): string[] | undefined {
  const encoded = env?.[OPEN_CODE_SELECTED_MODELS_ENV];
  if (!encoded) return undefined;
  try {
    return openCodeModelIds.safeParse(JSON.parse(encoded)).data;
  } catch {
    return undefined;
  }
}
