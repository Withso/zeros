import { randomUUID } from "node:crypto";
import * as childProcess from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { acquireExclusiveLock } from "../../../../../../scripts/exclusive-file-lock.mjs";
import { callHostAdmin, type HostAdminOp } from "../admin-channel";
import { runHostCli } from "../cli";
import { ensureHostIdentity } from "../host-db";
import type { Installation } from "../installation";
import { runInternalHost } from "../internal-launch";
import { hostProfileLayout } from "../profile";
import { runRelayHost } from "../relay-host";
import { openHostProfile } from "../start";
import { HOST_UPDATING, HostUpdatingError, openUpdate } from "../update-gate";
import { installationIdentity, recordHash, type PendingUpdate } from "../update-record";
import { waitForUpdate } from "../update-wait";
import { madeProfileRoot, profileRoot, windowsTimeout } from "./profile-fixtures";

const running = vi.hoisted(() => ({ installation: null as { root: string; version: number } | null }));
vi.mock("../installation", () => ({ runningInstallation: () => running.installation }));
vi.mock("node:child_process", async original => ({ ...await original<typeof childProcess>(), fork: vi.fn(() => { throw new Error("forked"); }) }));

const digest = (n: number) => String(n).repeat(64), COPY = "host.db.pre-migration-v3-20260101T000000Z.bak";

/** An installation being updated from version 1 to 2, and a profile that runs from it as a service. */
function updating() {
  const folder = mkdtempSync(join(realpathSync.native(tmpdir()), "zg-")), root = join(folder, "install");
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  onTestFinished(() => { running.installation = null; });
  madeProfileRoot(root);
  writeFileSync(join(root, "zeros.cjs"), "");
  const profile = profileRoot(join(folder, "p")), opened = openHostProfile({ root: profile });
  const { profileId } = ensureHostIdentity(opened.hostDb);
  opened.release();
  writeFileSync(join(profile, "service.json"), JSON.stringify({ profileId }), { mode: 0o600 });
  const id = randomUUID(), pending = join(root, "pending-update");
  const write = (phase: PendingUpdate["phase"], service: Partial<PendingUpdate["services"][number]> = {}, record: Partial<PendingUpdate> = {}) => {
    const text: PendingUpdate = { format: 2, id, installation: installationIdentity(root), from: { version: 1, digest: digest(1) }, to: { version: 2, digest: digest(2) }, phase,
      services: [{ label: `build.zeros.host.${profileId}`, identity: digest(3), copies: [COPY], manual: false, ...service }], ...record };
    writeFileSync(pending, JSON.stringify({ record: text, checksum: recordHash(JSON.stringify(text)) }), { mode: 0o600 });
    writeFileSync(join(root, "pending-update-id"), id, { mode: 0o600 });
  };
  const runs = (version: number): Installation => running.installation = { root, version };
  return { root, profile, id, pending, write, runs, data: hostProfileLayout(profile).dataDir, accept: () => rmSync(pending) };
}
const answer = (work: () => unknown) => { try { return work(); } catch (error) { return error instanceof HostUpdatingError ? "refused" : error; } };
const status = async (profile: string) => { const reply = await callHostAdmin(profile, { op: "status" }).catch(() => null); return reply?.ok && "status" in reply ? reply.status : null; };

describe("a profile while Zeros is being updated", () => {
  it("says for each version and step whether the profile may be used", () => {
    const u = updating(), at = (version: number) => answer(() => openUpdate(u.profile, u.runs(version))), wait = { id: u.id, installation: u.root, copies: [COPY] };
    expect(at(2)).toBeNull();
    const table: [PendingUpdate["phase"], Parameters<typeof u.write>[1], unknown, unknown][] = [
      ["stopping", {}, null, "refused"],
      ["publishing", {}, null, wait],
      ["publishing", { manual: true }, null, "refused"],
      ["publishing", { label: "build.zeros.host.other" }, null, "refused"],
      ["starting", {}, "refused", null],
      ["starting", { manual: true }, "refused", "refused"],
      ["starting", { label: "build.zeros.host.other" }, "refused", "refused"],
      ["rollback", {}, null, "refused"],
      ["restoring", {}, "refused", "refused"],
    ];
    for (const [phase, service, before, after] of table) {
      u.write(phase, service);
      expect([phase, service, at(1), at(2)]).toEqual([phase, service, before, after]);
      expect(at(3)).toBe("refused");
    }
    // Killed after the new version went and before its databases did.
    writeFileSync(join(u.data, "zeros.db.pre-migration-v9-20261221T000000Z.bak"), "");
    u.write("rollback");
    expect(at(1)).toBe("refused");
    writeFileSync(u.pending, "{", { mode: 0o600 });
    expect([at(1), at(2)]).toEqual(["refused", "refused"]);
  });

  it("opens only its databases, answers status and stop, and goes on once the update is accepted", async () => {
    const u = updating(), said: string[] = [];
    u.write("publishing");
    u.runs(2);
    const lock = acquireExclusiveLock({ file: join(u.root, "update.lock"), record: {}, classify: () => "stale" });
    onTestFinished(lock);
    const waiting = waitForUpdate(u.profile, { say: line => said.push(line), pollMs: 10 });
    await vi.waitFor(async () => expect(await status(u.profile)).toMatchObject({ updating: true, controllerSocket: null, controllers: { active: 0 } }), { timeout: 10_000 });
    const asked: HostAdminOp[] = [{ op: "grants.list" }, { op: "relay.invite" }, { op: "pairing.pending" }, { op: "repositories.list" }, { op: "workspaces.list" },
      { op: "grants.revoke", controllerId: randomUUID() }, { op: "desktop.standing", account: "a" }];
    for (const request of asked) await expect(callHostAdmin(u.profile, request), request.op).rejects.toThrow(HOST_UPDATING);
    const out: string[] = [];
    expect(await runHostCli(["status", "--profile", u.profile], { io: { out: line => out.push(line), err: line => out.push(line) } })).toBe(0);
    expect(out.join("\n")).toMatch(/Zeros is being updated/);
    // Its updater reads this before it undoes anything.
    expect(readFileSync(join(u.profile, "update-wait"), "utf8")).toBe(u.id);
    expect(said).toEqual(["Zeros is being updated. No device can use this computer until that is finished."]);
    u.accept();
    expect(await waiting).toBe(true);
    // Taken away only before the host works for somebody (serve.ts).
    expect([readFileSync(join(u.profile, "update-wait"), "utf8"), await status(u.profile)]).toEqual([u.id, null]);
    openHostProfile({ root: u.profile }).release();
  }, windowsTimeout(60_000));

  it("makes its whole start once its updater says so, and can still be undone", async () => {
    const u = updating();
    u.write("publishing");
    u.runs(2);
    const waiting = waitForUpdate(u.profile, { say: () => {}, pollMs: 10 });
    await vi.waitFor(async () => expect(await status(u.profile)).toMatchObject({ updating: true }), { timeout: 10_000 });
    u.write("starting");
    expect(await waiting).toBe(true);
    openHostProfile({ root: u.profile }).release();
    expect(readFileSync(join(u.profile, "update-wait"), "utf8")).toBe(u.id);
  }, windowsTimeout(60_000));

  it("stops when its updater asks, and says when no updater is left", async () => {
    const u = updating(), said: string[] = [];
    u.write("publishing");
    u.runs(2);
    const waiting = waitForUpdate(u.profile, { say: line => said.push(line), pollMs: 10 });
    const { bootId } = await vi.waitFor(async () => (await status(u.profile))!.bootId ? (await status(u.profile))! : Promise.reject(new Error("closed")), { timeout: 10_000 });
    await vi.waitFor(() => expect(said).toHaveLength(2));
    expect(said[1]).toMatch(/interrupted.*zeros update is run again/);
    expect(await callHostAdmin(u.profile, { op: "stop-if-idle", bootId })).toEqual({ ok: true, stopping: true });
    expect(await waiting).toBe(false);
    expect([existsSync(u.pending), said.length]).toEqual([true, 2]);
  }, windowsTimeout(60_000));

  it("costs a start without an update one look at a file", async () => {
    const u = updating();
    u.runs(2);
    const began = performance.now();
    for (let turn = 0; turn < 100; turn++) expect(await waitForUpdate(u.profile, { say: () => {} })).toBe(true);
    expect((performance.now() - began) / 100).toBeLessThan(5);
  });
});

describe("no way into a computer that is being updated", () => {
  const relay = ["--relay", "http://127.0.0.1:9"];
  it.each([
    ["a direct host", (root: string, deps: object) => runInternalHost(["start", "--profile", root], deps)],
    ["a host through Relay", (root: string, deps: object) => runRelayHost([...relay, "--profile", root], deps)],
  ].filter(([name]) => process.platform !== "win32" || name !== "a direct host") as [string, (root: string, deps: object) => Promise<number>][])(
    "%s listens to nobody but its owner, asks nobody and starts nothing until it is accepted", async (_, start) => {
      const u = updating(), listened: unknown[] = [], secret = vi.fn(async () => ""), fetched = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
      const listen = Server.prototype.listen, spied = vi.spyOn(Server.prototype, "listen").mockImplementation(function (this: Server, ...args: unknown[]) { listened.push(args[0]); return Reflect.apply(listen, this, args) as Server; } as typeof listen);
      onTestFinished(() => { fetched.mockRestore(); spied.mockRestore(); });
      u.write("publishing");
      u.runs(2);
      const lines: string[] = [], line = (text: string) => { lines.push(text); };
      const ended = start(u.profile, { secret, out: line, err: line, io: { out: line, err: line } });
      await vi.waitFor(async () => expect(await status(u.profile)).toMatchObject({ updating: true }), { timeout: 10_000 });
      expect([listened.length, secret.mock.calls.length, fetched.mock.calls.length, vi.mocked(childProcess.fork).mock.calls.length]).toEqual([1, 0, 0, 0]);
      expect(String(listened[0])).toMatch(process.platform === "win32" ? /pipe/ : /admin/);
      u.accept();
      await ended;
      expect(secret).toHaveBeenCalled();
    }, windowsTimeout(60_000));

  it("refuses every command that opens the profile itself", async () => {
    const u = updating(), lines: string[] = [], line = (text: string) => { lines.push(text); }, io = { out: line, err: line };
    u.write("restoring");
    u.runs(1);
    expect(() => openHostProfile({ root: u.profile })).toThrow(/interrupted\. Run zeros update again/);
    onTestFinished(acquireExclusiveLock({ file: join(u.root, "update.lock"), record: {}, classify: () => "stale" }));
    for (const args of [["grants", "list"], ["repositories", "list"], ["workspaces", "list"]]) {
      lines.length = 0;
      expect(await runInternalHost([...args, "--profile", u.profile], { io }), args.join(" ")).not.toBe(0);
      expect(lines.join("\n"), args.join(" ")).toContain(HOST_UPDATING);
    }
    expect(() => openHostProfile({ root: u.profile })).toThrow(HostUpdatingError);
  });

  // A profile's databases opened anywhere else would not be asked whether an update is open.
  it("opens a profile's databases in one place", () => {
    const folder = join(__dirname, ".."), openers = readdirSync(folder).filter(name => name.endsWith(".ts") &&
      /\b(?:openZerosDb|openHostStateDb)\)?\(|\bnew Database\(/.test(readFileSync(join(folder, name), "utf8").replace(/^\s*(?:\/\/|\*).*$/gm, "")));
    // The Mac app's own engine updates with the app. Stored history reads what the running host has open.
    expect(openers.filter(name => !name.startsWith("mac-") && name !== "stored-history.ts").sort()).toEqual(["host-db.ts", "start.ts"]);
  });
});
