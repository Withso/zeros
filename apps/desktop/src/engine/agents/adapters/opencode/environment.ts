import { parse, type ParseError } from "jsonc-parser";
import { OPEN_CODE_SELECTED_MODELS_ENV, openCodeKeyId } from "@zeros/protocol/opencode-providers";
import type { AcpCredentialSnapshot } from "@zeros/protocol/provider-auth";
import { z } from "zod";

const configObject = z.record(z.string(), z.unknown());

// Keep explicit denies and path/command-specific decisions. Add an asking
// default to rule maps before their more specific rules (last match wins).
function askByDefault(previous: unknown): unknown {
  if (previous === "deny") return previous;
  const rules = configObject.safeParse(previous);
  if (!rules.success) return "ask";
  const { "*": fallback, ...exceptions } = rules.data;
  return { "*": fallback === "deny" ? "deny" : "ask", ...exceptions };
}

export function openCodeEnvironment(
  merged: Readonly<Record<string, string>>,
  credentials: AcpCredentialSnapshot | null,
): Record<string, string> {
  const env: Record<string, string> = { ...merged };
  const model = env.ZEROS_OPENCODE_MODEL;
  delete env.ZEROS_OPENCODE_MODEL;
  delete env[OPEN_CODE_SELECTED_MODELS_ENV];
  let config: Record<string, unknown> = {};
  if (env.OPENCODE_CONFIG_CONTENT) {
    const errors: ParseError[] = [];
    const decoded = configObject.safeParse(parse(env.OPENCODE_CONFIG_CONTENT, errors, { allowTrailingComma: true }));
    if (errors.length || !decoded.success) {
      // Native configuration may contain secrets. Never propagate parser input.
      throw new Error("OpenCode's inline configuration must be a JSON object.");
    }
    config = decoded.data;
  }
  const previous = config.permission;
  const rules = typeof previous === "string" ? { "*": previous } : configObject.parse(previous ?? {});
  if (rules["*"] !== "deny") {
    config.permission = { ...rules, edit: askByDefault(rules.edit), bash: askByDefault(rules.bash) };
  }
  if (model) config.model = model;
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
  env.OPENCODE_FLAGS = [env.OPENCODE_FLAGS, "todo"].filter(Boolean).join(",");
  for (const [slot, key] of Object.entries(credentials?.keys ?? {})) {
    const id = slot.toUpperCase();
    if (openCodeKeyId.safeParse(id).success) env[id] = key;
  }
  return env;
}
