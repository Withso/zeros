import {
  antigravityMethodSchema,
  type AntigravityMethod,
} from "../shared/antigravity-settings";
import { GEMINI_KEY_SLOT } from "../src/engine/agents/adapters/antigravity/launch";
import {
  acpCredentialStatus,
  readAcpCredentialSnapshot,
  resetAcpCredential,
  saveAcpCredentialKey,
  selectAcpCredentialMethod,
} from "./acp-provider-credentials";
import { readSecretValues } from "./secret-store";

const PROVIDER = "antigravity";

export function readAntigravityPublicStatus() {
  const saved = acpCredentialStatus(PROVIDER);
  return {
    method: antigravityMethodSchema.parse(
      saved?.method === "api-key" ? "apiKey" : (saved?.method ?? "cli"),
    ),
    keyConfigured: saved?.configured.includes(GEMINI_KEY_SLOT) ?? false,
    revision: saved?.revision ?? "",
  };
}

export function readAntigravityCredentials() {
  return readAcpCredentialSnapshot(PROVIDER);
}

export function antigravityCredentialRecoveryAvailable(): boolean {
  try {
    readAcpCredentialSnapshot(PROVIDER);
    return false;
  } catch {
    try {
      // Validate the store separately so a repair is offered only for an unreadable credential.
      readSecretValues([]);
      return true;
    } catch {
      return false;
    }
  }
}

export function resetAntigravityCredential(): boolean {
  return resetAcpCredential(PROVIDER);
}

export function saveAntigravityKey(key: string | null) {
  return saveAcpCredentialKey(PROVIDER, GEMINI_KEY_SLOT, key);
}

export function selectAntigravityAuth(method: AntigravityMethod) {
  return selectAcpCredentialMethod(
    PROVIDER,
    method === "apiKey" ? "api-key" : method,
  );
}

export function completeAntigravityGoogleLogin(
  expectedRevision: string,
): boolean {
  const { revision, method } = readAntigravityPublicStatus();
  if (expectedRevision !== revision || method === "apiKey") return false;
  return selectAcpCredentialMethod(
    PROVIDER,
    method,
    undefined,
    revision || null,
  );
}
