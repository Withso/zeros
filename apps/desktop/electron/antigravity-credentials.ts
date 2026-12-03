import {
  antigravityMethodSchema,
  type AntigravityMethod,
} from "../src/shared/antigravity-settings";
import { GEMINI_KEY_SLOT } from "../src/engine/agents/adapters/antigravity/launch";
import {
  acpCredentialStatus,
  readAcpCredentialSnapshot,
  saveAcpCredentialKey,
  selectAcpCredentialMethod,
} from "./acp-provider-credentials";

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
