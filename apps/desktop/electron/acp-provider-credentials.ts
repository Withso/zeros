import { randomUUID } from "node:crypto";
import {
  acpCredentialSetSchema,
  type AcpCredentialSnapshot,
} from "@zeros/protocol/provider-auth";
import { readSecretValues, updateSecretValues } from "./secret-store";

// Private Electron account. The renderer's keychain allowlist excludes this name.
const STORE = "acp-provider-connections";

function decode(raw: string | null): Record<string, AcpCredentialSnapshot> {
  if (raw === null) return {};
  try {
    return acpCredentialSetSchema.parse(JSON.parse(raw));
  } catch {
    throw new Error("Could not read the saved agent connections.");
  }
}

export function readAcpCredentialsForEngine() {
  return decode(readSecretValues([STORE])[STORE]);
}

export function readAcpCredentialSnapshot(providerId: string) {
  const all = readAcpCredentialsForEngine();
  return Object.hasOwn(all, providerId) ? all[providerId] : null;
}

export function acpCredentialStatus(providerId: string) {
  const snapshot = readAcpCredentialSnapshot(providerId);
  if (!snapshot) return null;
  const { keys, ...status } = snapshot;
  return { ...status, configured: Object.keys(keys) };
}

function change(
  providerId: string,
  edit: (snapshot: AcpCredentialSnapshot) => void,
  expectedRevision?: string | null,
) {
  let changed = false;
  updateSecretValues([STORE], (values) => {
    const all = decode(values[STORE]);
    const revision = Object.hasOwn(all, providerId)
      ? all[providerId].revision
      : null;
    if (expectedRevision !== undefined && expectedRevision !== revision)
      return values;
    const next = Object.hasOwn(all, providerId)
      ? all[providerId]
      : { method: "cli", revision: "", keys: {} };
    edit(next);
    next.revision = randomUUID();
    const validated = acpCredentialSetSchema.safeParse({
      ...all,
      [providerId]: next,
    });
    if (!validated.success) throw new Error("Invalid agent connection.");
    changed = true;
    return { [STORE]: JSON.stringify(validated.data) };
  });
  return changed;
}

export function saveAcpCredentialKey(
  providerId: string,
  id: string,
  value: string | null,
) {
  change(providerId, (snapshot) => {
    if (value === null) delete snapshot.keys[id];
    else snapshot.keys = { ...snapshot.keys, [id]: value };
  });
}

export function selectAcpCredentialMethod(
  providerId: string,
  method: string,
  accountId?: string,
  expectedRevision?: string | null,
) {
  return change(
    providerId,
    (snapshot) => {
      snapshot.method = method;
      snapshot.accountId = accountId;
    },
    expectedRevision,
  );
}
