import { parse, type ParseError } from "jsonc-parser";
import { OPEN_CODE_SELECTED_MODELS_ENV, openCodeKeyId } from "@zeros/protocol/opencode-providers";
import type { AcpCredentialSnapshot } from "@zeros/protocol/provider-auth";
import { z } from "zod";
import { OPENCODE_CHECKOUT_INSTRUCTIONS_ENV } from "./checkout-instructions";

const configObject = z.record(z.string(), z.unknown());

/** `instructions`: a file OpenCode reads as instructions, after any the account's own inline configuration names. */
export function openCodeLaunchEnvironment(
  merged: Readonly<Record<string, string>>,
  permissionPlugin: string,
  instructions?: string,
): Record<string, string> {
  const env = { ...merged };
  const model = env.ZEROS_OPENCODE_MODEL;
  delete env.ZEROS_OPENCODE_MODEL;
  delete env[OPENCODE_CHECKOUT_INSTRUCTIONS_ENV];
  delete env[OPEN_CODE_SELECTED_MODELS_ENV];
  let config: Record<string, unknown> = {};
  if (env.OPENCODE_CONFIG_CONTENT) {
    const errors: ParseError[] = [];
    const decoded = configObject.safeParse(parse(env.OPENCODE_CONFIG_CONTENT, errors, { allowTrailingComma: true }));
    if (errors.length || !decoded.success) throw new Error("OpenCode's inline configuration must be a JSON object.");
    config = decoded.data;
  }
  const plugins = config.plugins ?? [];
  if (!Array.isArray(plugins)) throw new Error("OpenCode's plugins configuration must be a list.");
  config.plugins = [...plugins.filter(plugin => plugin !== permissionPlugin), permissionPlugin];
  if (instructions) {
    const named = config.instructions ?? [];
    if (!Array.isArray(named)) throw new Error("OpenCode's instructions configuration must be a list.");
    config.instructions = [...named, instructions];
  }
  if (model) config.model = model;
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
  env.OPENCODE_FLAGS = [env.OPENCODE_FLAGS, "todo"].filter(Boolean).join(",");
  return env;
}

export function openCodeEnvironment(
  merged: Readonly<Record<string, string>>,
  credentials: AcpCredentialSnapshot | null,
): Record<string, string> {
  const env = { ...merged };
  for (const [slot, key] of Object.entries(credentials?.keys ?? {})) {
    const id = slot.toUpperCase();
    if (openCodeKeyId.safeParse(id).success) env[id] = key;
  }
  return env;
}
