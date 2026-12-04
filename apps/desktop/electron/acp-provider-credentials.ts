import { randomUUID } from "node:crypto";
import {
  acpCredentialSetSchema,
  acpCredentialSnapshotSchema,
  projectAcpCredentialRecords,
  type ProviderCredentials,
  type AcpCredentialSnapshot,
} from "@zeros/protocol/provider-auth";
import {
  readSecretAccountNames,
  readSecretValues,
  updateSecretValues,
  repairSecretIf,
  ACP_CREDENTIAL_ACCOUNT as STORE,
} from "./secret-store";

function slot(providerId: string) {
  if (
    !/^[a-z0-9][a-z0-9._-]{0,99}$/.test(providerId) ||
    ["constructor", "prototype", "__proto__"].includes(providerId)
  )
    throw new Error("Invalid provider ID");
  return STORE + ":" + providerId;
}

function legacyProjection(): Pick<
  ProviderCredentials,
  "acp" | "acpUnavailable"
> {
  try {
    const raw = readSecretValues([STORE])[STORE];
    return raw == null ? {} : projectAcpCredentialRecords(JSON.parse(raw));
  } catch {
    return { acpUnavailable: true };
  }
}

export function readAcpCredentialsForEngine(): Pick<
  ProviderCredentials,
  "acp" | "acpUnavailable"
> {
  const legacy = legacyProjection();
  let names: string[];
  try {
    names = readSecretAccountNames(STORE + ":");
  } catch {
    return { acpUnavailable: true };
  }
  const records: Record<string, unknown> = { ...legacy.acp };
  if (Array.isArray(legacy.acpUnavailable)) {
    for (const id of legacy.acpUnavailable) records[id] = null;
  }
  for (const name of names) {
    const id = name.slice(STORE.length + 1);
    try {
      const raw = readSecretValues([name])[name];
      if (raw != null) records[id] = JSON.parse(raw);
    } catch {
      records[id] = null;
    }
  }
  const privateRecords = projectAcpCredentialRecords(records);
  return legacy.acpUnavailable === true
    ? { ...privateRecords, acpUnavailable: true }
    : privateRecords;
}

function legacySnapshot(providerId: string) {
  const legacy = legacyProjection();
  if (
    legacy.acpUnavailable === true ||
    legacy.acpUnavailable?.includes(providerId)
  )
    throw new Error("Re-enter this provider’s saved connection.");
  return legacy.acp?.[providerId] ?? null;
}

export function readAcpCredentialSnapshot(providerId: string) {
  const name = slot(providerId);
  try {
    const raw = readSecretValues([name])[name];
    if (raw == null) return legacySnapshot(providerId);
    return acpCredentialSnapshotSchema.parse(JSON.parse(raw));
  } catch {
    throw new Error("Re-enter this provider’s saved connection.");
  }
}

/** Explicit Settings recovery after a provider record cannot be decrypted. */
export function resetAcpCredential(providerId: string) {
  return repairSecretIf(
    slot(providerId),
    JSON.stringify({ method: "cli", revision: randomUUID(), keys: {} }),
    () => {
      try {
        readAcpCredentialSnapshot(providerId);
        return false;
      } catch {
        return true;
      }
    },
  );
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
  const name = slot(providerId);
  updateSecretValues([name], (values) => {
    const raw = values[name];
    let existing: AcpCredentialSnapshot | null;
    try {
      existing =
        raw == null
          ? legacySnapshot(providerId)
          : acpCredentialSnapshotSchema.parse(JSON.parse(raw));
    } catch {
      throw new Error("Re-enter this provider’s saved connection.");
    }
    if (
      expectedRevision !== undefined &&
      expectedRevision !== (existing?.revision ?? null)
    )
      return values;
    const next = existing ?? { method: "cli", revision: "", keys: {} };
    edit(next);
    next.revision = randomUUID();
    const validated = acpCredentialSetSchema.safeParse({ [providerId]: next });
    if (!validated.success) throw new Error("Invalid agent connection.");
    changed = true;
    return { [name]: JSON.stringify(next) };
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
