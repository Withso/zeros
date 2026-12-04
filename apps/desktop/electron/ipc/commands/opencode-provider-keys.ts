import { openCodeApiKey, openCodeKeyId } from "@zeros/protocol/opencode-providers";
import { acpCredentialStatus, resetAcpCredential, saveAcpCredentialKey } from "../../acp-provider-credentials";
import { readSecretValues } from "../../secret-store";
import { pushProviderCredentialsToEngine } from "../../sidecar";
import type { CommandHandler } from "../router";

const PROVIDER = "opencode";

function inventory() {
  let status;
  try {
    status = acpCredentialStatus(PROVIDER);
  } catch {
    // Offer repair only when the shared store itself is readable and this provider's record is not.
    readSecretValues([]);
    return { ids: [], revision: null, unreadable: true as const };
  }
  const ids = (status?.configured ?? []).map(slot => slot.toUpperCase()).filter(id => openCodeKeyId.safeParse(id).success);
  return { ids, revision: status?.revision ?? null };
}

export const openCodeProviderKeys: CommandHandler = async args => {
  if (args.action === "save") {
    const id = openCodeKeyId.safeParse(args.id);
    const value = openCodeApiKey.nullable().safeParse(args.value);
    if (!id.success) throw new Error("Unknown OpenCode provider.");
    if (!value.success) throw new Error("Enter a valid provider API key.");
    await saveAcpCredentialKey(PROVIDER, id.data.toLowerCase(), value.data);
    await pushProviderCredentialsToEngine();
  } else if (args.action === "reset") {
    // The core rechecks under the store lock, so a record repaired elsewhere is kept.
    if (resetAcpCredential(PROVIDER)) await pushProviderCredentialsToEngine();
  } else if (args.action !== "list") {
    throw new Error("Unknown OpenCode key action.");
  }
  return inventory();
};
