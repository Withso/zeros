import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { constants } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemoteCapability } from "@zeros/protocol/remote-host";
import { HostControllers } from "../controllers";
import { ensureHostIdentity } from "../host-db";
import { HostReceiptLedger } from "../receipt-ledger";
import { HostRepositories } from "../repositories";
import { cloneFailure, HostRepositoryPreparations, privateFolder } from "../repository-preparation";
import { openHostProfile, type OpenHostProfile } from "../start";
import { cleanUpHostProcesses, git, tempDir } from "./host-process-fixtures";
import { madeProfileRoot, onWindows, posixOnly, profileRoot, windowsOnly } from "./profile-fixtures";

// Every case runs Git many times, which takes Windows several seconds each.
if (onWindows) vi.setConfig({ testTimeout: 60_000 });

let profile: OpenHostProfile | null = null;
afterEach(async () => {
  profile?.release();
  profile = null;
  await cleanUpHostProcesses();
});

function world() {
  const t = madeProfileRoot(path.join(tempDir("zprep-unit-"), "owner"));
  const root = profileRoot(path.join(t, "p"));
  const folder = madeProfileRoot(path.join(t, "code")), source = path.join(t, "web.git");
  const seed = madeProfileRoot(path.join(t, "seed"));
  git(seed, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(seed, "README.md"), "x\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "x");
  git(t, "clone", "-q", "--bare", seed, source);
  const opened = profile = openHostProfile({ root });
  const db = opened.hostDb;
  const protect = { profileRoot: opened.layout.root, desktopRoots: opened.desktopRoots };
  const identity = ensureHostIdentity(db);
  const repositories = new HostRepositories(db, protect);
  const controllers = new HostControllers(db, identity, { repositoryActive: id => repositories.isActive(id) });
  const url = pathToFileURL(source).href;
  const preparation = { sources: [url], capabilities: ["read", "create-workspace"] as RemoteCapability[] };
  const { controllerId } = controllers.issue({ repositories: {}, preparation });
  const suffixes: string[] = [];
  const make = () => new HostRepositoryPreparations(db, repositories, protect, Date.now, () => suffixes.shift() ?? "f00d00");
  const preparations = make();
  preparations.setFolder(folder);
  const prepare = (on = preparations, authorized: () => boolean = () => true) => {
    const operationId = randomUUID();
    new HostReceiptLedger(db, opened.bootId).claim({
      operationId, controllerId, ...identity, payloadDigest: "a".repeat(64), target: { kind: "host" }, state: "accepted", recordedAt: 1,
    });
    return on.prepare({ operationId, controllerId, grantEpoch: 1, source: url, permission: () => authorized() ? preparation : undefined, usable: () => false, reuseOnly: false });
  };
  const rows = () => db.prepare("SELECT state FROM host_repository_preparations ORDER BY started_at, state").all().map(row => (row as { state: string }).state);
  return { t, db, folder, repositories, controllers, controllerId, preparations, make, prepare, suffixes, rows, profileRoot: opened.layout.root };
}

describe("where a clone goes", () => {
  it("never writes into, adopts or removes a folder already there", async () => {
    const w = world();
    for (const [suffix, fill] of [["empty", () => undefined], ["full", (at: string) => fs.writeFileSync(path.join(at, "mine"), "mine")]] as const) {
      const occupied = path.join(w.folder, `web-${suffix}`);
      fs.mkdirSync(occupied);
      fill(occupied);
      w.suffixes.push(suffix);
      await expect(w.prepare()).rejects.toMatchObject({ code: "repository-folder-occupied" });
    }
    fs.writeFileSync(path.join(w.folder, "web-file"), "mine");
    w.suffixes.push("file");
    await expect(w.prepare()).rejects.toMatchObject({ code: "repository-folder-occupied" });
    expect(fs.readdirSync(w.folder).sort()).toEqual(["web-empty", "web-file", "web-full"]);
    expect(fs.readdirSync(path.join(w.folder, "web-full"))).toEqual(["mine"]);
    expect(w.repositories.list()).toEqual([]);
  });

  it("leaves alone a folder that appeared there during the clone", async () => {
    const w = world();
    const late = path.join(w.folder, "web-late");
    w.suffixes.push("late");
    // Read throughout the clone, and last just before the clone would be put in place.
    await expect(w.prepare(undefined, () => {
      if (fs.readdirSync(w.folder).length) fs.mkdirSync(late, { recursive: true });
      return true;
    })).rejects.toMatchObject({ code: "repository-folder-occupied" });
    expect(fs.readdirSync(w.folder)).toEqual(["web-late"]);
    expect(w.rows()).toEqual(["removed"]);
    expect(w.make().recover()).toEqual({ removed: 0, left: 0 });
    expect(fs.existsSync(late)).toBe(true);
  });

  it.each(["withdrawPreparation", "revoke"] as const)("approves nothing after %s, even when the clone finished before anything noticed", async change => {
    const w = world();
    const preparing = w.prepare(undefined, () => true);
    w.controllers[change](w.controllerId);
    await expect(preparing).rejects.toMatchObject({ code: "repository-source-not-allowed" });
    expect(fs.readdirSync(w.folder)).toEqual([]);
    expect(w.repositories.list()).toEqual([]);
    expect(w.rows()).toEqual(["removed"]);
    expect(w.db.prepare("SELECT * FROM host_prepared_repositories").all()).toEqual([]);
  });

  it("keeps the approved checkout under the same recorded identity rules as any other, on every platform's paths", async () => {
    const w = world();
    expect(await w.prepare()).toEqual({ repositoryId: "web-f00d00", origin: "cloned" });
    const root = path.join(w.folder, "web-f00d00");
    expect(w.repositories.root("web-f00d00")).toBe(root);
    expect(w.controllers.grant(w.controllerId)?.repositories).toEqual({ "web-f00d00": ["read", "create-workspace"] });
    expect(w.rows()).toEqual(["approved"]);
    expect(() => w.db.prepare("UPDATE host_repository_preparations SET state = 'removed'").run()).toThrow(/ended preparation/);
    // An id is never used again, even once retired and deleted.
    w.repositories.retire("web-f00d00");
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    w.suffixes.push("f00d00", "f00d00", "beef00");
    expect(await w.prepare()).toEqual({ repositoryId: "web-beef00", origin: "cloned" });
  });

  windowsOnly("records a drive path the way the host stores every Windows path", async () => {
    const w = world();
    const { folder } = w.db.prepare("SELECT folder FROM host_preparation_folder").get() as { folder: string };
    expect(folder).toMatch(/^\/[A-Z]:\//i);
    expect(w.preparations.folder()).toBe(w.folder);
    expect(() => w.preparations.setFolder("\\\\server\\share\\code")).toThrow(/absolute path/);
    expect(() => w.preparations.setFolder("code")).toThrow(/absolute path/);
  });
});

describe("the owner's clone folder", () => {
  it("must be a private folder of this account, apart from Zeros's own", () => {
    const w = world();
    const refuses = (folder: string, why: RegExp) => expect(() => w.preparations.setFolder(folder), folder).toThrow(why);
    refuses("code", /absolute path/);
    if (!onWindows) refuses(path.join(w.t, "missing"), /not a folder/);
    refuses(path.join(w.t, "seed", "README.md"), /not a folder/);
    refuses(path.join(w.t, "seed"), /itself a repository/);
    refuses(w.profileRoot, /overlaps/);
    refuses(w.t, /overlaps/);
    refuses(madeProfileRoot(path.join(w.profileRoot, "workspaces", "nested")), /overlaps/);
    expect(w.preparations.folder()).toBe(w.folder);
    expect(w.preparations.setFolder(null)).toBeNull();
    expect(w.preparations.folder()).toBeNull();
  });

  it("stops being offered once it is gone or replaced by a link", () => {
    const w = world();
    fs.renameSync(w.folder, `${w.folder}-moved`);
    expect(w.preparations.folder()).toBeNull();
    expect(w.preparations.chosen()).toEqual({ folder: w.folder, usable: false });
    fs.symlinkSync(`${w.folder}-moved`, w.folder, "junction");
    expect(w.preparations.folder()).toBeNull();
  });

  it("is checked on Windows as the profile is, since mode bits say nothing there", () => {
    const at = tempDir("zprep-acl-"), stat = fs.lstatSync(at, { bigint: true });
    const checked: string[] = [];
    expect(privateFolder(at, stat, { platform: "win32", windowsStorage: root => { checked.push(root); } })).toBe(true);
    expect(privateFolder(at, stat, { platform: "win32", windowsStorage: () => { throw new Error("shared"); } })).toBe(false);
    expect(checked).toEqual([at]);
  });

  windowsOnly("is made private when it doesn't exist yet, and refused once anyone else can write to it", () => {
    const w = world();
    const made = path.join(w.t, "made");
    expect(w.preparations.setFolder(made)).toBe(made);
    execFileSync("icacls", [made, "/grant", "*S-1-1-0:(OI)(CI)M"]);
    expect(w.preparations.chosen()).toEqual({ folder: made, usable: false });
    expect(() => w.preparations.setFolder(made)).toThrow(/no one else may write/);
  });

  posixOnly("is refused while others may write to it", () => {
    const w = world();
    fs.chmodSync(w.folder, 0o777);
    expect(w.preparations.folder()).toBeNull();
    expect(() => w.preparations.setFolder(w.folder)).toThrow(/no one else may write/);
  });
});

describe("clones an earlier run never finished", () => {
  /** A preparation as a killed host left it, with `at` holding whatever is on disk. */
  function interrupted(w: ReturnType<typeof world>, state: "cloning" | "publishing", id: string) {
    const operationId = randomUUID();
    new HostReceiptLedger(w.db, randomUUID()).claim({
      operationId, controllerId: w.controllerId, hostId: randomUUID(), profileId: randomUUID(), payloadDigest: "a".repeat(64), target: { kind: "host" }, state: "accepted", recordedAt: 1,
    });
    const staging = path.join(w.folder, `.zeros-preparing-${operationId}`), root = path.join(w.folder, id);
    const stored = (w.db.prepare("SELECT folder FROM host_preparation_folder").get() as { folder: string }).folder;
    w.db.prepare("INSERT INTO host_repository_preparations (operation_id, controller_id, repository_id, folder, state, started_at) VALUES (?, ?, ?, ?, ?, 1)")
      .run(operationId, w.controllerId, id, stored, state);
    const record = (column: "staging" | "checkout", at: string) => {
      const { ino, birthtimeNs } = fs.lstatSync(at, { bigint: true });
      w.db.prepare(`UPDATE host_repository_preparations SET ${column} = ? WHERE operation_id = ?`).run(`${ino}:${birthtimeNs}`, operationId);
    };
    return { staging, root, record };
  }

  it("removes the staging folder and a checkout that was never approved", () => {
    const w = world();
    const a = interrupted(w, "cloning", "web-a"), b = interrupted(w, "publishing", "web-b"), c = interrupted(w, "publishing", "web-c"), d = interrupted(w, "cloning", "web-d");
    for (const at of [path.join(a.staging, "checkout"), b.staging, path.join(b.root, ".git"), c.staging, c.root, d.staging]) fs.mkdirSync(at, { recursive: true });
    a.record("staging", a.staging);
    b.record("staging", b.staging);
    b.record("checkout", b.root);
    // Killed after its name was claimed, before the checkout moved into it.
    c.record("staging", c.staging);
    expect(w.make().recover()).toEqual({ removed: 4, left: 0 });
    expect(fs.readdirSync(w.folder)).toEqual([]);
    expect(w.make().recover()).toEqual({ removed: 0, left: 0 });
  });

  it("never touches a folder it can't prove is its own", () => {
    const w = world();
    const a = interrupted(w, "publishing", "web-a");
    for (const at of [a.staging, a.root]) fs.mkdirSync(at);
    a.record("staging", a.staging);
    a.record("checkout", a.staging);
    fs.rmSync(a.staging, { recursive: true });
    fs.mkdirSync(a.staging);
    for (const at of [a.staging, a.root]) fs.writeFileSync(path.join(at, "mine"), "mine");
    expect(w.make().recover()).toEqual({ removed: 0, left: 1 });
    expect(fs.readFileSync(path.join(a.root, "mine"), "utf8")).toBe("mine");
    expect(fs.readFileSync(path.join(a.staging, "mine"), "utf8")).toBe("mine");
    expect(w.repositories.list()).toEqual([]);
  });
});

describe("what a failed clone is called", () => {
  it.each([{ code: "ENOSPC" }, { code: "EDQUOT" }, { code: `Unknown system error -${constants.errno.EDQUOT}`, errno: -constants.errno.EDQUOT }])("no space, when the disk or this account's share of it is full: %o", async says => {
    const w = world();
    vi.spyOn(w.suffixes, "shift").mockImplementation(() => { throw Object.assign(new Error("full"), says); });
    await expect(w.prepare()).rejects.toMatchObject({ code: "repository-not-enough-space" });
  });

  it.each([
    ["fatal: could not read Username for 'https://git.example': terminal prompts disabled", "repository-credentials-required"],
    ["fatal: Authentication failed for 'https://git.example/org/web/'", "repository-credentials-required"],
    ["error: The requested URL returned error: 403", "repository-credentials-required"],
    ["fatal: unable to access 'https://git.example/': Could not resolve host: git.example", "repository-unreachable"],
    ["fatal: unable to access 'https://git.example/': SSL certificate problem: self-signed certificate", "repository-unreachable"],
    ["remote: Repository not found.\nfatal: repository 'https://git.example/org/web/' not found", "repository-not-available"],
    ["fatal: transport 'ext' not allowed", "repository-source-not-allowed"],
    ["fatal: source repository is shallow, reject to clone.", "repository-incomplete"],
    ["fatal: write error: No space left on device\nfatal: fetch-pack: invalid index-pack output", "repository-not-enough-space"],
    ["error: file write error: Disk quota exceeded\nfatal: early EOF", "repository-not-enough-space"],
    ["fatal: something new", "repository-not-available"],
  ])("%s", (stderr, code) => {
    expect(cloneFailure(stderr)).toBe(code);
  });
});
