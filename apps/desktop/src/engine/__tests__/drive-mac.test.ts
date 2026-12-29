import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { driveFolders } from "../drive/folders";
import { DriveRuntime } from "../drive/runtime";
import { projectForRoot, upsertRepoByRoot, prepareGithubRemoteIdentities } from "../db/projects";
import { openZerosDb } from "../db/database";
import { setStateRootForTesting } from "../git/state";
import type { Discovery } from "../../../shared/drive-control";

const account = randomUUID(),
  organization = randomUUID(),
  project = randomUUID(),
  drive = randomUUID(),
  personal = randomUUID();
let root: string, repo: string, runtime: DriveRuntime, requests: unknown[], result: Discovery | "offline" | "denied";
function add(name: string, repository = "123") {
  const repoRoot = join(root, name);
  mkdirSync(repoRoot);
  execFileSync("git", ["init", "-q"], { cwd: repoRoot });
  upsertRepoByRoot({ repoRoot, originUrl: "https://github.com/org/" + name });
  const p = projectForRoot(repoRoot)!;
  prepareGithubRemoteIdentities(p, [
    {
      remote: "origin",
      url: p.originUrl!,
      repositoryId: repository,
      nodeId: "node" + repository,
      owner: "org",
      repo: name,
    },
  ]);
  return repoRoot;
}
const read = (path: string) => readFileSync(path, "utf8");
const rows = (name: "drives" | "drive_rooms") =>
  openZerosDb()
    .prepare("SELECT * FROM " + name)
    .all();
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "drive-mac-"));
  setStateRootForTesting(join(root, "data"));
  mkdirSync(join(root, "data/.appdata"), { recursive: true });
  vi.stubEnv("ZEROS_DATA_DIR", join(root, "data/.appdata"));
  vi.stubEnv("ZEROS_DRIVE_ENABLED", "1");
  repo = add("one");
  requests = [];
  result = { matches: [], grant: null, ambiguous: [0] };
  runtime = new DriveRuntime((line) => {
    const { id, account, repositories } = JSON.parse(line);
    if (repositories) requests.push(repositories);
    queueMicrotask(() =>
      runtime.accept({
        type: "host.drive.reply",
        id,
        account,
        ...(repositories ? (typeof result === "string" ? { error: result } : { data: result }) : {}),
      }),
    );
  });
});
afterEach(async () => {
  await runtime.stop();
  vi.unstubAllEnvs();
  setStateRootForTesting(null);
  rmSync(root, { recursive: true, force: true });
});
it("makes no request or new room with the switch off and never adopts an existing local Drive", async () => {
  await runtime.configure(true);
  await driveFolders()!.open(null, repo);
  expect(rows("drives")).toHaveLength(1);
  await runtime.configure(true, account);
  await driveFolders()!.open(null, repo);
  expect(requests).toEqual([]);
  expect(rows("drive_rooms")).toEqual([]);
  expect(existsSync(join(repo, ".context/drive-private"))).toBe(false);
});
it("asks once by GitHub id and does not create a Drive on an ambiguous answer", async () => {
  await runtime.configure(true, account);
  await Promise.all([repo, add("two")].map((path) => driveFolders()!.open(null, path)));
  expect(requests).toEqual([[{ repository: "123" }]]);
  expect(rows("drives")).toEqual([]);
  expect(rows("drive_rooms")).toEqual([]);
  expect(existsSync(join(repo, ".context/drive"))).toBe(false);
});
it("batches opened repositories and leaves a Free checkout local", async () => {
  result = { matches: [], grant: null, ambiguous: [] };
  await runtime.configure(true, account);
  await Promise.all([repo, add("two", "456")].map((path) => driveFolders()!.open(null, path)));
  expect(requests).toEqual([[{ repository: "123" }, { repository: "456" }]]);
  expect(rows("drives")).toHaveLength(2);
});
it("shares a room across checkouts and Finder, separates private files and never hands a previous user’s copies to another login", async () => {
  const { start, ticket, connect, entry } = await import(
    new URL("../../../../drive-rooms/test/harness.ts", import.meta.url).href
  );
  const h = await start();
  const c = await connect(h, drive, "cloud", { organization: true });
  const p = await connect(h, personal, "cloud-private");
  try {
    c.send("save", { entries: [entry("MEMORY.md", "shared")] });
    p.send("save", { entries: [entry("personal", "mine")] });
    await Promise.all([c.next("answers"), p.next("answers")]);
    result = {
      matches: [{ index: 0, organization, organizationName: "Team", project, projectName: "Project", shared: true }],
      ambiguous: [],
      grant: {
        drives: [
          { id: drive, project, kind: "project" },
          { id: personal, project, kind: "private" },
        ],
        refused: [],
        origin: await h.url(),
        expires: Date.now() + 3599000,
        ticket: ticket([drive, personal], "desktop-mac", { account, organization: true }),
      },
    };
    await runtime.configure(true, account);
    const folders = driveFolders()!,
      other = add("two");
    await Promise.all([folders.open(null, repo), folders.open(null, other)]);
    const end = await folders.begin(null, repo, { chatId: "chat" });
    const finder = join(root, "data/drive/Team/Project");
    await vi.waitFor(
      () => {
        for (const folder of [join(repo, ".context/drive"), join(other, ".context/drive"), finder])
          expect(read(join(folder, "MEMORY.md"))).toBe("shared");
        expect(read(join(repo, ".context/drive-private/personal"))).toBe("mine");
      },
      { timeout: 7000 },
    );
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" })).toBe("");
    expect(requests).toHaveLength(1);
    expect(rows("drives")).toEqual([]);
    expect(await folders.opening(undefined, repo)).toContain("Read .context/drive/MEMORY.md first");
    expect(await folders.command(repo, undefined, "chat", "agent", "drive.status", {}, () => {})).toMatchObject({
      pending: 0,
    });
    writeFileSync(join(finder, "report"), "answer");
    await vi.waitFor(() => expect(read(join(other, ".context/drive/report"))).toBe("answer"), { timeout: 7000 });
    runtime.accept({ type: "host.drive.reset" });
    await expect(folders.command(repo, undefined, "chat", "agent", "drive.status", {}, () => {})).rejects.toThrow();
    await end?.();
    // Pending Local attribution would keep the turn and its previous
    // account's entire session alive after sign-out.
    expect(folders["pending"].size).toBe(0);
    const online = result;
    result = "offline";
    await runtime.configure(true, randomUUID());
    expect(await folders.opening(undefined, repo)).toBeUndefined();
    expect(read(join(repo, ".context/drive-private/personal"))).toBe("mine");
    expect(rows("drives")).toEqual([]);
    await runtime.configure(true, account);
    await folders.open(null, repo);
    expect(await folders.opening(undefined, repo)).toContain("MEMORY.md");
    const finish = await folders.begin(null, repo, { chatId: "offline" });
    const status = () => folders.command(repo, undefined, "offline", "codex", "drive.status", {}, () => {});
    writeFileSync(join(repo, ".context/drive/offline"), "send only for the first account");
    await vi.waitFor(async () => expect(await status()).toMatchObject({ pending: 1 }), { timeout: 4000 });
    runtime.accept({ type: "host.drive.reset" });
    await finish?.();
    const before = (await h.inspect(drive).stats()).counter;
    await runtime.configure(true, randomUUID());
    await folders.open(null, repo);
    expect(await folders.opening(undefined, repo)).toBeUndefined();
    expect((await h.inspect(drive).stats()).counter).toBe(before);
    result = online;
    await runtime.configure(true, account);
    await vi.waitFor(async () => expect((await h.inspect(drive).stats()).counter).toBe(before + 1), { timeout: 6500 });
    c.send("read", { path: "offline" });
    expect((await c.next("read")).text).toBe("send only for the first account");
  } finally {
    c.close();
    p.close();
    await runtime.stop();
    await h.close();
  }
}, 25000);

it("keeps the Local tab, Git exclusions, chat edits and Finder on the original store with Cloud off", async () => {
  const { handleDrive } = await import("../drive/window");
  const write = vi.fn();
  runtime = new DriveRuntime(write);
  await runtime.configure(true);
  const folders = driveFolders()!;
  await folders.open(null, repo);
  const context = join(repo, ".context/drive");
  const finish = await folders.begin(null, repo, { chatId: "local" });
  writeFileSync(join(context, "MEMORY.md"), "from a local agent");
  await finish?.();
  const finder = join(root, "data/drive/one");
  expect(read(join(finder, "MEMORY.md"))).toBe("from a local agent");
  writeFileSync(join(finder, "MEMORY.md"), "edited in Finder");
  // Local intake lets an editor settle for one second.
  await vi.waitFor(
    async () => {
      await folders.poll();
      await folders.open(null, repo);
      expect(read(join(context, "MEMORY.md"))).toBe("edited in Finder");
    },
    { timeout: 5000, interval: 250 },
  );
  const tab = await handleDrive("drive.drives", {}, true);
  expect(tab).toMatchObject({ available: true, drives: [expect.any(Object)] });
  expect(rows("drives")).toHaveLength(1);
  expect(rows("drive_rooms")).toEqual([]);
  expect(write).not.toHaveBeenCalled();
  expect(existsSync(join(root, "data/.appdata/drive-machines"))).toBe(false);
  expect(existsSync(join(repo, ".context/drive-private"))).toBe(false);
  expect(read(join(repo, ".git/info/exclude"))).not.toContain("drive-private");
  expect(execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" })).toBe("");
});

it("revokes just the affected folder and stops publishing immediately", async () => {
  const { start, ticket } = await import(new URL("../../../../drive-rooms/test/harness.ts", import.meta.url).href);
  const h = await start();
  try {
    result = {
      matches: [{ index: 0, organization, organizationName: "Team", project, projectName: "Project", shared: true }],
      ambiguous: [],
      grant: {
        drives: [
          { id: drive, project, kind: "project" },
          { id: personal, project, kind: "private" },
        ],
        refused: [],
        origin: await h.url(),
        expires: Date.now() + 3599000,
        ticket: ticket([drive, personal], "desktop-mac", { account, organization: true }),
      },
    };
    await runtime.configure(true, account);
    const folders = driveFolders()!;
    const end = await folders.begin(null, repo, { chatId: "chat" });
    await h.inspect(personal).revoke("desktop-mac", 1);
    await vi.waitFor(() => expect(rows("drive_rooms")).toMatchObject([{ revoked: 2 }]));
    writeFileSync(join(repo, ".context/drive-private/draft"), "private");
    writeFileSync(join(repo, ".context/drive/report"), "shared");
    await vi.waitFor(() => expect(read(join(root, "data/drive/Team/Project/report"))).toBe("shared"), {
      timeout: 4500,
    });
    expect((await h.inspect(personal).stats()).counter).toBe(0);
    await h.inspect(drive).revoke("desktop-mac", 1);
    await vi.waitFor(() => expect(rows("drive_rooms")).toMatchObject([{ revoked: 3 }]));
    expect(await folders.opening(undefined, repo)).toBeUndefined();
    await expect(folders.command(repo, undefined, "chat", "codex", "drive.list", {}, () => {})).rejects.toThrow();
    await end?.();
    expect(read(join(repo, ".context/drive/report"))).toBe("shared");
  } finally {
    await runtime.stop();
    await h.close();
  }
}, 18000);

it("keeps a later Local project out of a reserved organization folder even after switching Cloud off", async () => {
  const { MacCatalog } = await import("../drive/mac-catalog");
  const catalog = new MacCatalog(account);
  catalog.register(
    { repository: "123" },
    { index: 0, organization, organizationName: "Team", project, projectName: "Reports", shared: true },
    {
      drives: [
        { id: drive, project, kind: "project" },
        { id: personal, project, kind: "private" },
      ],
      ticket: "",
      origin: "https://example.invalid",
      expires: 0,
      refused: [],
    },
  );
  const org = join(root, "data/drive/Team");
  mkdirSync(join(org, "Reports"), { recursive: true });
  writeFileSync(join(org, "Reports/private"), "team data");
  const path = add("Team", "987");
  await runtime.configure(true);
  await driveFolders()!.open(null, path);
  expect(rows("drives")).toMatchObject([{ finder_name: "Team 2" }]);
  expect(existsSync(join(org, ".zeros-drive"))).toBe(false);
  expect(existsSync(join(path, ".context/drive/Reports/private"))).toBe(false);
});

it("batches one hundred recent projects, leaves older ones asleep and resumes their queued work", async () => {
  const { MacCatalog } = await import("../drive/mac-catalog");
  const { Journal } = await import("../../../../../packages/drive-machine/src/journal");
  const catalog = new MacCatalog(account);
  for (let i = 1; i <= 102; i++) {
    const id = randomUUID(),
      repoId = String(1000 + i),
      projectId = randomUUID();
    const repoRoot = join(root, "project" + i);
    mkdirSync(repoRoot);
    upsertRepoByRoot({ repoRoot, originUrl: "https://github.com/org/p" + i });
    const p = projectForRoot(repoRoot)!;
    prepareGithubRemoteIdentities(p, [
      {
        remote: "origin",
        url: p.originUrl!,
        repositoryId: repoId,
        nodeId: "node" + repoId,
        owner: "org",
        repo: "p" + i,
      },
    ]);
    catalog.register(
      { repository: repoId },
      {
        index: 0,
        organization,
        organizationName: "Team",
        project: projectId,
        projectName: "Project" + i,
        shared: true,
      },
      {
        drives: [
          { id, project: projectId, kind: "project" },
          { id: randomUUID(), project: projectId, kind: "private" },
        ],
        ticket: "",
        origin: "https://example.invalid",
        expires: 0,
        refused: [],
      },
    );
    if (i <= 2) openZerosDb().prepare("UPDATE drive_rooms SET last_used=1 WHERE repository=?").run(repoId);
    if (i === 1) {
      const db = new Journal(join(root, "data/.appdata/drive-machines", account), id);
      db.enqueue("finder", "note", undefined, Buffer.from("keep me"), "hash");
      db.close();
    }
  }
  await runtime.configure(true, account);
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  expect(requests[0]).toHaveLength(100);
  expect(requests[1]).toEqual([{ repository: "1001" }]);
  expect(requests.flat()).not.toContainEqual({ repository: "1002" });
}, 20000);

it("doesn't wait a second time for a ticket when the turn has already spent its startup budget", async () => {
  runtime = new DriveRuntime((line) => {
    const { id, account, repositories } = JSON.parse(line);
    if (!repositories) queueMicrotask(() => runtime.accept({ type: "host.drive.reply", id, account }));
  });
  await runtime.configure(true, account);
  const folders = driveFolders()!;
  const finish = await folders.begin(null, repo, { chatId: "waiting" });
  const hint = await Promise.race([
    folders.opening(undefined, repo),
    new Promise((resolve) => setTimeout(() => resolve("still waiting"), 400)),
  ]);
  expect(hint).toBeUndefined();
  expect(rows("drives")).toEqual([]);
  runtime.accept({ type: "host.drive.reset" });
  await finish?.();
}, 6500);

it("retires an idle project from hourly renewal after seven days with the engine still open", async () => {
  const { MacCatalog } = await import("../drive/mac-catalog");
  new MacCatalog(account).register(
    { repository: "123" },
    { index: 0, organization, organizationName: "Team", project, projectName: "Docs", shared: true },
    {
      drives: [
        { id: drive, project, kind: "project" },
        { id: personal, project, kind: "private" },
      ],
      ticket: "",
      origin: "https://example.invalid",
      expires: 0,
      refused: [],
    },
  );
  result = "offline";
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    await runtime.configure(true, account);
    const tick = () => new Promise<void>((done) => setImmediate(done));
    await tick();
    await tick();
    expect(requests).toHaveLength(1);
    vi.setSystemTime(Date.now() + 8 * 86400000);
    await vi.advanceTimersByTimeAsync(1100);
    await tick();
    expect(requests).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it("does not let a direct tab request make an ambiguous project permanently Local", async () => {
  const { handleDrive } = await import("../drive/window");
  await runtime.configure(true, account);
  await driveFolders()!.open(null, repo);
  await handleDrive("drive.list", { repoRoot: repo }, true);
  await handleDrive("drive.create", { id: projectForRoot(repo)!.canonicalId, path: "new", kind: "file" }, true);
  expect(rows("drives")).toEqual([]);
});
