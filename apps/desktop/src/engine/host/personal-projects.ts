import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod";
import { RemoteCapabilitySchema, type RemoteCapability, type RemoteGrant } from "@zeros/protocol/remote-host";
import { HostDirectoryStore } from "./directory-store";

const capabilities = z.array(RemoteCapabilitySchema).min(1).max(7);
export const PersonalProjectChoiceSchema = z.strictObject({
  preview: z.string().regex(/^[a-f0-9]{64}$/), capabilities,
}).nullable();
export type PersonalProjectChoice = z.infer<typeof PersonalProjectChoiceSchema>;
export interface PersonalProjectView {
  ownWorkspaces: boolean;
  covered: string[];
  selected: string[];
  capabilities: RemoteCapability[] | null;
  preview: string;
}

function owner(db: Database.Database, deviceKey: string | null) {
  const record = new HostDirectoryStore(db).read();
  const directory = record?.directory;
  if (!directory || directory.machine.machineId !== record.machineId)
    throw new Error("Enroll this host and wait for its signed directory first.");
  if (directory.machine.kind !== "personal")
    throw new Error("This is an organization machine. Its administrator chooses projects for each person.");
  const { machineId, ownerId } = directory.machine;
  if (!deviceKey || !directory.members.some(m => m.accountId === ownerId && m.devices.includes(deviceKey)))
    throw new Error("Choose a paired device listed for the owner of this personal machine.");
  return { machineId, ownerId };
}

// A checkout brought by a controller has its own approval and withdrawal rules.
function projects(db: Database.Database, selected: RemoteGrant["repositories"]) {
  const ids = db.prepare(`SELECT repository_id FROM host_repositories r WHERE retired_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM host_repository_preparations p WHERE p.repository_id = r.repository_id)
    AND NOT EXISTS (SELECT 1 FROM host_repository_projects p WHERE p.repository_id = r.repository_id)
    ORDER BY repository_id`).pluck().all() as string[];
  return ids.filter(id => !Object.hasOwn(selected, id));
}

function allowed(grant: RemoteGrant, requested: RemoteCapability[]) {
  // Two partial grants must never add up to a command neither one permits.
  return Object.values(grant.repositories).some(existing => requested.every(c => existing.includes(c))) &&
    (!requested.includes("run-agent") || (requested.includes("read") && requested.includes("edit") && requested.includes("terminal")));
}

function saved(db: Database.Database, grant: RemoteGrant, deviceKey: string | null) {
  const row = db.prepare("SELECT * FROM host_personal_projects WHERE controller_id = ?").get(grant.controllerId) as
    { machine_id: string; owner_id: string; capabilities: string } | undefined;
  if (!row) return null;
  const { machineId, ownerId } = owner(db, deviceKey);
  if (row.machine_id !== machineId || row.owner_id !== ownerId) return null;
  const caps = capabilities.parse(JSON.parse(row.capabilities));
  return allowed(grant, caps) ? caps : null;
}

export function personalAccess(db: Database.Database, grant: RemoteGrant, deviceKey: string): RemoteGrant["repositories"] {
  try {
    const caps = saved(db, grant, deviceKey);
    return caps ? Object.fromEntries(projects(db, grant.repositories).map(id => [id, caps])) : {};
  } catch {
    // A missing or unreadable choice never broadens a device's own pairing.
    return {};
  }
}

export function personalProjects(db: Database.Database, grant: RemoteGrant, deviceKey: string | null,
  ownWorkspaces: boolean, now: number, choice?: PersonalProjectChoice): PersonalProjectView {
  const identity = owner(db, deviceKey);
  const covered = projects(db, grant.repositories);
  const selected = Object.keys(grant.repositories).sort();
  const current = saved(db, grant, deviceKey);
  const view = (caps: RemoteCapability[] | null) => ({
    ownWorkspaces, covered, selected, capabilities: caps,
    preview: createHash("sha256").update(JSON.stringify([identity, grant, ownWorkspaces, covered, caps])).digest("hex"),
  });
  if (choice === undefined) return view(current);
  if (choice === null) {
    db.prepare("DELETE FROM host_personal_projects WHERE controller_id = ?").run(grant.controllerId);
  } else {
    if (choice.preview !== view(current).preview) throw new Error("The device or projects changed. Review them again.");
    if (!allowed(grant, capabilities.parse(choice.capabilities)))
      throw new Error("Choose permissions this pairing already has together on one repository. Run agent also needs Read, Edit and Terminal.");
    db.prepare(`INSERT INTO host_personal_projects (controller_id, machine_id, owner_id, capabilities, confirmed_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(controller_id) DO UPDATE SET machine_id = excluded.machine_id,
      owner_id = excluded.owner_id, capabilities = excluded.capabilities, confirmed_at = excluded.confirmed_at`)
      .run(grant.controllerId, identity.machineId, identity.ownerId, JSON.stringify(choice.capabilities), now);
  }
  return view(choice?.capabilities ?? null);
}
