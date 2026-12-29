import { check } from "./git.js";

export type Address = { version: 2; workspace: string; object: string; madeAt: number };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const root = "cloud-v2/small-backups/v2/";

export function objectFor(workspace: string, id: string) {
  check(uuid.test(workspace) && uuid.test(id));
  return root + workspace + "/" + id + ".zsb";
}

export function ownsObject(workspace: string, object: string) {
  const prefix = root + workspace + "/";
  return uuid.test(workspace) && object.startsWith(prefix) && object.endsWith(".zsb") &&
    uuid.test(object.slice(prefix.length, -4));
}

export function binding({ workspace, object, madeAt, version }: Address) {
  check(version === 2 && ownsObject(workspace, object) && Number.isSafeInteger(madeAt) && madeAt > 0);
  return Buffer.from(JSON.stringify(["zeros-small-backup", version, workspace, object, madeAt]));
}
