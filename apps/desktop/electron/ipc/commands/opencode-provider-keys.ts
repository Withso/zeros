import { openCodeApiKey, openCodeKeyId } from "@zeros/protocol/opencode-providers";
import { acpCredentialStatus, saveAcpCredentialKey } from "../../acp-provider-credentials";
import { pushProviderCredentialsToEngine } from "../../sidecar";
import type { CommandHandler } from "../router";

export const openCodeProviderKeys: CommandHandler = async args => {
  if (args.action === "save") {
    const id = openCodeKeyId.safeParse(args.id);
    const value = openCodeApiKey.nullable().safeParse(args.value);
    if (!id.success) throw new Error("Unknown OpenCode provider.");
    if (!value.success) throw new Error("Enter a valid provider API key.");
    await saveAcpCredentialKey("opencode", id.data.toLowerCase(), value.data);
    await pushProviderCredentialsToEngine();
  } else if (args.action !== "list") {
    throw new Error("Unknown OpenCode key action.");
  }

  const status = await acpCredentialStatus("opencode");
  const ids = (status?.configured ?? []).map(slot => slot.toUpperCase()).filter(id => openCodeKeyId.safeParse(id).success);
  return { ids, revision: status?.revision ?? null };
};
