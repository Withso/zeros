import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { REMOTE_DIRECTORY_DEFAULT_AGE_MS, RemoteDirectorySchema } from "@zeros/protocol/remote-directory";
import { generateDeviceKey } from "../device-keys";
import { HostDirectoryStore } from "../directory-store";
import { ensureHostIdentity } from "../host-db";
import { SERVICE_EXIT } from "../service-exit";
import { clearServiceMarker, writeServiceMarker } from "../service-marker";
import { openHostProfile } from "../start";
import { madeProfileRoot, posixOnly, windowsTimeout } from "./profile-fixtures";

const found = vi.hoisted(() => ({ services: [] as { label: string; argv: string[] }[], live: [] as { profileId: string; profileRoot: string }[] }));
vi.mock("../service-inventory", async original => ({ ...await original<typeof import("../service-inventory")>(), installedServices: () => found.services }));
vi.mock("../direct-registration", async original => ({ ...await original<typeof import("../direct-registration")>(), runningDirectHosts: () => found.live }));
vi.setConfig({ testTimeout: windowsTimeout(120_000) ?? 15_000 });

beforeEach(() => { Object.assign(found, { services: [], live: [] }); vi.resetModules(); });
afterEach(() => { vi.unstubAllGlobals(); });

/** A released program, which knows its own folder. */
async function installed() {
  vi.stubGlobal("__ZEROS_CLI_PLACE__", { place: "alpha", title: "Zeros Alpha" });
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "zch-"))), folder = join(home, ".local-zeros-alpha");
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(folder, { mode: 0o700 });
  return { home, folder, ...await import("../computer-here") };
}

/** A computer that was added, and the list that Zeros signed for it. */
function added(root: string, kind: "personal" | "organization" | null = "personal") {
  const profile = openHostProfile({ root: madeProfileRoot(root) }), { hostDb } = profile, key = generateDeviceKey().signer.publicKey, accountId = randomUUID(), machineId = randomUUID();
  try {
    const { hostId, profileId } = ensureHostIdentity(hostDb), owner = { accountId, name: "Tester", role: "owner" as const };
    new HostDirectoryStore(hostDb).enroll({ machineId, origin: "https://api.example", trust: { sequence: 1, key }, personalOwner: kind === "personal" ? accountId : null }, 1);
    if (kind) hostDb.prepare("UPDATE host_directory SET revision = 1, document = ?").run(JSON.stringify(RemoteDirectorySchema.parse({
      format: 1, audience: { hostId, profileId, hostKey: key }, revision: 1, nonce: randomBytes(32).toString("base64url"), issuedAt: 1, maxAgeMs: kind === "personal" ? null : REMOTE_DIRECTORY_DEFAULT_AGE_MS,
      machine: { machineId, kind, ownerId: accountId, trustedPeople: false, offlineHistory: "allowed" }, projects: [],
      members: [{ ...owner, trusted: false, fullTerminal: false, git: null, devices: [], projects: [] }],
    })));
    return profileId;
  } finally { profile.release(); }
}

it("knows from its own folder that it was removed, until it is set up again", async () => {
  const { home, folder, removedHere } = await installed(), root = join(folder, "profile");
  expect(removedHere(home)).toBe(false);
  const profileId = added(root);
  expect(removedHere(home)).toBe(false);
  writeServiceMarker(root, profileId, SERVICE_EXIT.needsSignIn);
  expect(removedHere(home)).toBe(false);
  writeServiceMarker(root, profileId, SERVICE_EXIT.ended);
  expect(removedHere(home)).toBe(true);
  // Something works in that folder, so somebody is at it already.
  const busy = openHostProfile({ root });
  try { expect(removedHere(home)).toBe(false); } finally { busy.release(); }
  clearServiceMarker(root);
  expect(removedHere(home)).toBe(false);
});

it("looks at the newest of its folders, as setup does", async () => {
  const { home, folder, removedHere } = await installed(), first = join(folder, "profile");
  writeServiceMarker(first, added(first), SERVICE_EXIT.ended);
  const second = join(folder, "profile-2"), profileId = added(second);
  expect(removedHere(home)).toBe(false);
  writeServiceMarker(second, profileId, SERVICE_EXIT.ended);
  expect(removedHere(home)).toBe(true);
});

it.each(["organization", null] as const)("says nothing where setup would lead wrong or the folder can't tell: %s", async kind => {
  const { home, folder, removedHere } = await installed(), root = join(folder, "profile");
  writeServiceMarker(root, added(root, kind), SERVICE_EXIT.ended);
  expect(removedHere(home)).toBe(false);
});

it("finds the one computer here by its service, or by its folder without one, and none where there are several", async () => {
  const { home, folder, onlyHostHere } = await installed(), root = join(folder, "profile"), other = join(home, "other");
  const service = (at: string) => ({ label: `build.zeros.host.${randomUUID()}`, argv: ["/node", "--no-global-search-paths", "/zeros.cjs", "host", "service", "run", "--profile", at] });
  expect(onlyHostHere(home)).toBeNull();
  mkdirSync(root);
  expect(onlyHostHere(home)).toBe(root);
  found.services = [service(root)];
  expect(onlyHostHere(home)).toBe(root);
  found.services = [service(other)];
  expect(onlyHostHere(home)).toBeNull();
  rmSync(root, { recursive: true });
  expect(onlyHostHere(home)).toBe(other);
  found.services.push(service(join(home, "third")));
  expect(onlyHostHere(home)).toBeNull();
});

it("knows no folder of its own in a build that isn't installed as one computer's", async () => {
  const { home } = await installed();
  vi.unstubAllGlobals(); vi.resetModules();
  const { onlyHostHere, removedHere } = await import("../computer-here");
  mkdirSync(join(home, ".local-zeros-dev", "profile"), { recursive: true });
  expect([onlyHostHere(home), removedHere(home)]).toEqual([null, false]);
});

posixOnly("says it first where `zeros` is typed alone, and nowhere else", async () => {
  const { home, folder } = await installed(), root = join(folder, "profile"), place = join(home, "place.mjs");
  writeFileSync(place, 'globalThis.__ZEROS_CLI_PLACE__ = { place: "alpha", title: "Zeros Alpha" };\n');
  writeServiceMarker(root, added(root), SERVICE_EXIT.ended);
  const zeros = (...args: string[]) => {
    const { status, stderr } = spawnSync(process.execPath, ["--import", place, "--import", "tsx", join(__dirname, "../../../internal-host-entry.ts"), ...args], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: home } });
    return [status, stderr.split("\n")[0]];
  };
  const help = expect.stringMatching(/^Zeros internal CLI\./);
  expect([zeros(), zeros("--help"), zeros("nothing")]).toEqual([[2, "This computer was removed from your account. Run zeros setup to add it again."], [0, help], [2, help]]);
});
