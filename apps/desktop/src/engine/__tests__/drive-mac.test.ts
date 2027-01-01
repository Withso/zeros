import { setDrivePlatform } from "./drive-platform";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { driveFolders } from "../drive/folders";
import { driveRoomsTable } from "../drive/mac-table";
import { projectForRoot, upsertRepoByRoot, prepareGithubRemoteIdentities } from "../db/projects";
import { openZerosDb } from "../db/database";
import { setStateRootForTesting } from "../git/state";
import { request, type Discovery } from "../../../shared/drive-control";
import { ConnectedDrives } from "./drive-mac-connected";

const account = randomUUID(),
  organization = randomUUID(),
  project = randomUUID(),
  drive = randomUUID(),
  personal = randomUUID();
let root: string,
  repo: string,
  runtime: ConnectedDrives,
  requests: unknown[],
  result: Discovery | "offline" | "denied" | "unconfigured";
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
  setDrivePlatform("darwin");
  openZerosDb().exec(driveRoomsTable);
  repo = add("one");
  requests = [];
  result = { matches: [], grant: null, ambiguous: [0] };
  runtime = new ConnectedDrives((line) => {
    const { id, account, repositories } = request.parse(JSON.parse(line));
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
  vi.restoreAllMocks();
  setStateRootForTesting(null);
  rmSync(root, { recursive: true, force: true });
});
it("keeps an existing Local Drive when the answer is ambiguous", async () => {
  await runtime.configure();
  await driveFolders()!.open(null, repo);
  expect(rows("drives")).toHaveLength(1);
  await runtime.configure(account);
  await driveFolders()!.open(null, repo);
  await vi.waitFor(() => expect(requests).toEqual([[{ repository: "123" }]]));
  expect(rows("drive_rooms")).toEqual([]);
  expect(existsSync(join(repo, ".context/drive-private"))).toBe(false);
});
it("asks once by GitHub id and keeps Local on an ambiguous answer", async () => {
  await runtime.configure(account);
  await Promise.all([repo, add("two")].map((path) => driveFolders()!.open(null, path)));
  await vi.waitFor(() => expect(requests).toEqual([[{ repository: "123" }]]));
  expect(rows("drives")).toHaveLength(1);
  expect(rows("drive_rooms")).toEqual([]);
  expect(existsSync(join(repo, ".context/drive"))).toBe(true);
});
it("batches opened repositories and leaves a Free checkout local", async () => {
  result = { matches: [], grant: null, ambiguous: [] };
  await runtime.configure(account);
  await Promise.all([repo, add("two", "456")].map((path) => driveFolders()!.open(null, path)));
  await vi.waitFor(() => expect(requests).toEqual([[{ repository: "123" }, { repository: "456" }]]));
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
    await runtime.configure(account);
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
    await runtime.configure(randomUUID());
    expect(await folders.opening(undefined, repo)).toBeUndefined();
    expect(read(join(repo, ".context/drive-private/personal"))).toBe("mine");
    expect(rows("drives")).toEqual([]);
    await runtime.configure(account);
    await folders.open(null, repo);
    expect(await folders.opening(undefined, repo)).toContain("MEMORY.md");
    const finish = await folders.begin(null, repo, { chatId: "offline" });
    const status = () => folders.command(repo, undefined, "offline", "codex", "drive.status", {}, () => {});
    writeFileSync(join(repo, ".context/drive/offline"), "send only for the first account");
    await vi.waitFor(async () => expect(await status()).toMatchObject({ pending: 1 }), { timeout: 4000 });
    runtime.accept({ type: "host.drive.reset" });
    await finish?.();
    const before = (await h.inspect(drive).stats()).counter;
    await runtime.configure(randomUUID());
    await folders.open(null, repo);
    expect(await folders.opening(undefined, repo)).toBeUndefined();
    expect((await h.inspect(drive).stats()).counter).toBe(before);
    result = online;
    await runtime.configure(account);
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
  runtime = new ConnectedDrives(write);
  await runtime.configure();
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
    await runtime.configure(account);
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
  await runtime.configure(account);
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  expect(requests[0]).toHaveLength(100);
  expect(requests[1]).toEqual([{ repository: "1001" }]);
  expect(requests.flat()).not.toContainEqual({ repository: "1002" });
}, 20000);

it("doesn't wait a second time for a ticket when the turn has already spent its startup budget", async () => {
  runtime = new ConnectedDrives((line) => {
    const { id, account, repositories } = request.parse(JSON.parse(line));
    if (!repositories) queueMicrotask(() => runtime.accept({ type: "host.drive.reply", id, account }));
  });
  await runtime.configure(account);
  const folders = driveFolders()!;
  const started = performance.now();
  const finish = await folders.begin(null, repo, { chatId: "waiting" });
  const hint = await Promise.race([
    folders.opening(undefined, repo),
    new Promise((resolve) => setTimeout(() => resolve("still waiting"), 400)),
  ]);
  expect(performance.now() - started).toBeLessThan(1000);
  expect(hint).toContain(".context/drive");
  expect(rows("drives")).toHaveLength(1);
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
    await runtime.configure(account);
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

it("keeps the tab writable on an ambiguous Personal project", async () => {
  const { handleDrive } = await import("../drive/window");
  await runtime.configure(account);
  await driveFolders()!.open(null, repo);
  await handleDrive("drive.list", { repoRoot: repo }, true);
  expect(
    await handleDrive("drive.create", { id: projectForRoot(repo)!.canonicalId, path: "new", kind: "file" }, true),
  ).toMatchObject({ available: true });
  expect(rows("drives")).toHaveLength(1);
});

it("always asks for an organization workspace even with Local files for the same repository", async () => {
  await runtime.configure();
  const folders = driveFolders()!;
  await folders.open(null, repo);
  writeFileSync(join(repo, ".context/drive/note"), "personal");
  await folders.open(null, repo, { end: true });
  await runtime.configure(account);
  const path = add("second");
  expect(await runtime.mac!.open({ id: "work", path, repoRoot: repo, organizationId: organization })).toBe(true);
  expect(requests).toContainEqual([{ repository: "123", organization }]);
  expect(read(join(repo, ".context/drive/note"))).toBe("personal");
});
it.each(["offline", "denied", "unconfigured"] as const)(
  "gives a Personal agent its Local folder and memory when %s",
  async (answer) => {
    result = answer;
    await runtime.configure(account);
    const folders = driveFolders()!;
    expect(await folders.opening(undefined, repo)).toContain(".context/drive");
    const finish = await folders.begin(null, repo, { chatId: "personal" });
    writeFileSync(join(repo, ".context/drive/MEMORY.md"), "mine");
    await finish?.();
    expect(await folders.opening(undefined, repo)).toContain("Read .context/drive/MEMORY.md first");
    expect(rows("drive_rooms")).toEqual([]);
  },
);
it.each(["unconfigured", "empty"])(
  "waits six hours after %s across all checkouts",
  async (kind) => {
    result = kind === "empty" ? { matches: [], grant: null, ambiguous: [], noProjects: true } : "unconfigured";
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    try {
      await runtime.configure(account);
      await driveFolders()!.open(null, repo);
      const tick = () => new Promise<void>((done) => setImmediate(done));
      await tick();
      await tick();
      await vi.advanceTimersByTimeAsync(3600000);
      await driveFolders()!.open(null, add("three", "999"));
      await tick();
      await tick();
      expect(requests).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5 * 3600000 + 1);
      await tick();
      await tick();
      expect(requests).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  },
  15000,
);

async function projectRoom() {
  const { start, ticket, connect, entry } = await import(
    new URL("../../../../drive-rooms/test/harness.ts", import.meta.url).href
  );
  const h = await start();
  const c = await connect(h, drive, "observer");
  c.send("save", { entries: [entry("report", "shared")] });
  await c.next("answers");
  const grant = {
    matches: [{ index: 0, organization, organizationName: "Team", project, projectName: "Docs", shared: true }],
    ambiguous: [],
    grant: {
      drives: [
        { id: drive, project, kind: "project" as const },
        { id: personal, project, kind: "private" as const },
      ],
      ticket: ticket([drive, personal], "desktop-mac", { account, organization: true }),
      origin: await h.url(),
      expires: Date.now() + 3599000,
      refused: [],
    },
  };
  return {
    grant,
    counter: async () => (await h.inspect(drive).stats()).counter,
    async close() {
      c.close();
      await runtime.stop();
      await h.close();
    },
  };
}

it("hands off an empty Local folder when the first offline lookup recovers with the app open", async () => {
  const room = await projectRoom();
  try {
    result = "offline";
    await runtime.configure(account);
    await driveFolders()!.open(null, repo);
    const dir = join(repo, ".context/drive");
    expect(read(join(dir, ".zeros-drive"))).not.toContain("mac:");
    result = room.grant;
    await vi.waitFor(() => expect(read(join(dir, "report"))).toBe("shared"), { timeout: 5500 });
    expect(read(join(dir, ".zeros-drive"))).toContain("mac:");
    expect(requests).toHaveLength(2);
    expect(await room.counter()).toBe(1);
  } finally {
    await room.close();
  }
}, 12000);

it.each(["agent", "bin", "finder"])(
  "retains a match but never shares private Local contents (%s)",
  async (where) => {
    const room = await projectRoom();
    try {
      const { handleDrive } = await import("../drive/window");
      await runtime.configure();
      const folders = driveFolders()!;
      await folders.open(null, repo);
      const dir = join(repo, ".context/drive"),
        before = read(join(dir, ".zeros-drive"));
      if (where === "bin") {
        const id = projectForRoot(repo)!.canonicalId;
        const created = await handleDrive("drive.create", { id, path: "private", kind: "file" }, true);
        if (!("file" in created) || !created.file) throw Error("no file");
        await handleDrive("drive.delete", { files: [created.file] }, true);
        expect(
          openZerosDb().prepare("SELECT count(*) FROM drive_files WHERE deleted_at IS NOT NULL").pluck().get(),
        ).toBe(1);
      } else if (where === "finder") writeFileSync(join(root, "data/drive/one/private"), "my note");
      result = "offline";
      await runtime.configure(account);
      const end = await folders.begin(null, repo, { chatId: "mine" });
      if (where === "agent") writeFileSync(join(dir, "note"), "my note");
      result = room.grant;
      await vi.waitFor(() => expect(runtime.mac!.suggestion({ repository: "123" })).toMatchObject({ project }), {
        timeout: 4500,
      });
      await end?.();
      await folders.open(null, repo);
      expect(read(join(dir, ".zeros-drive"))).toBe(before);
      expect(existsSync(join(dir, "report"))).toBe(false);
      expect(await room.counter()).toBe(1);
      if (where === "agent") expect(read(join(dir, "note"))).toBe("my note");
    } finally {
      await room.close();
    }
  },
  12000,
);

it("reaches a checkout through a link in its path, but never through a link in the checkout", async () => {
  const room = await projectRoom();
  try {
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(root, join(root, "link"));
    const linked = add("linked", "456");
    mkdirSync(join(linked, ".context"));
    symlinkSync(join(root, "elsewhere"), join(linked, ".context/drive"));
    result = room.grant;
    await runtime.configure(account);
    const work = { repoRoot: repo, organizationId: organization };
    await runtime.mac!.open({ ...work, id: "work", path: join(root, "link/one") });
    await vi.waitFor(() => expect(read(join(repo, ".context/drive/report"))).toBe("shared"), { timeout: 4000 });
    expect(runtime.mac!.has("work")).toBe(true);
    await runtime.mac!.open({ ...work, id: "linked", path: join(root, "link/linked") });
    expect(runtime.mac!.has("linked")).toBe(false);
    expect(readdirSync(join(root, "elsewhere"))).toEqual([]);
  } finally {
    await room.close();
  }
}, 12000);

it("keeps the organization's checkout separate from Personal through sign-out during a write", async () => {
  const room = await projectRoom();
  try {
    await runtime.configure();
    const folders = driveFolders()!;
    await folders.open(null, repo);
    writeFileSync(join(repo, ".context/drive/note"), "mine");
    await folders.open(null, repo, { end: true });
    result = room.grant;
    await runtime.configure(account);
    const path = add("organization");
    await runtime.mac!.open({ id: "work", path, repoRoot: repo, organizationId: organization });
    const dir = join(path, ".context/drive");
    await vi.waitFor(() => expect(read(join(dir, "report"))).toBe("shared"), { timeout: 4000 });
    expect(existsSync(join(dir, "note"))).toBe(false);
    writeFileSync(join(dir, "in-progress"), "pending");
    runtime.accept({ type: "host.drive.reset" });
    writeFileSync(join(dir, "in-progress"), "after sign-out");
    await new Promise((resolve) => setTimeout(resolve, 1300));
    expect(await room.counter()).toBe(1);
    expect(read(join(dir, "in-progress"))).toBe("after sign-out");
    expect(read(join(repo, ".context/drive/note"))).toBe("mine");
  } finally {
    await room.close();
  }
}, 12000);

it("keeps an unmarked Personal folder with files Local even when the server answers immediately", async () => {
  const room = await projectRoom();
  try {
    const dir = join(repo, ".context/drive");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "MEMORY.md"), "unpublished");
    result = room.grant;
    await runtime.configure(account);
    const folders = driveFolders()!;
    await folders.open(null, repo);
    expect(await folders.opening(undefined, repo)).toContain("Read .context/drive/MEMORY.md first");
    expect(rows("drives")).toHaveLength(1);
    expect(read(join(dir, "MEMORY.md"))).toBe("unpublished");
    expect(await room.counter()).toBe(1);
  } finally {
    await room.close();
  }
}, 10000);

it("keeps both projects after a refused renewal and revokes only a missing project on a successful retry", async () => {
  const two = add("two", "456"),
    second = randomUUID();
  const projects = [project, second];
  const good: Discovery = {
    ambiguous: [],
    matches: projects.map((id, index) => ({
      index,
      project: id,
      organization,
      organizationName: "Team",
      projectName: "Docs" + index,
      shared: true,
    })),
    grant: {
      origin: "http://127.0.0.1:1",
      ticket: Buffer.from(JSON.stringify({ access: {} })).toString("base64url") + ".x",
      expires: Date.now() + 3600000,
      refused: [],
      drives: projects.flatMap((project) => [
        { id: randomUUID(), project, kind: "project" as const },
        { id: randomUUID(), project, kind: "private" as const },
      ]),
    },
  };
  result = good;
  await runtime.configure(account);
  const f = driveFolders()!;
  await Promise.all([repo, two].map((path) => f.open(null, path)));
  const state = () => openZerosDb().prepare("SELECT revoked FROM drive_rooms ORDER BY project_name").pluck().all();
  expect(state()).toEqual([0, 0]);
  const tick = () => new Promise<void>((done) => setImmediate(done));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  try {
    const advance = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      await tick();
      await tick();
    };
    result = "denied";
    runtime.mac!["schedule"](10);
    await advance(10);
    expect(requests).toHaveLength(2);
    expect(state()).toEqual([0, 0]);
    await advance(59999);
    expect(requests).toHaveLength(2);
    await advance(1);
    expect(requests).toHaveLength(3);
    expect(state()).toEqual([0, 0]);
    result = { ...good, matches: good.matches.slice(0, 1) };
    await advance(119999);
    expect(requests).toHaveLength(3);
    await advance(1);
    expect(requests).toHaveLength(4);
    expect(state()).toEqual([0, 3]);
  } finally {
    vi.useRealTimers();
  }
}, 15000);

it("holds edits after a denied renewal, then sends them on the next valid ticket", async () => {
  const room = await projectRoom();
  try {
    result = room.grant;
    await runtime.configure(account);
    const f = driveFolders()!;
    await f.open(null, repo);
    const dir = join(repo, ".context/drive");
    await vi.waitFor(() => expect(read(join(dir, "report"))).toBe("shared"), { timeout: 3500 });
    result = "denied";
    runtime.mac!["schedule"](1);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    const end = await f.begin(null, repo, { chatId: "queued" });
    writeFileSync(join(dir, "note"), "pending");
    await vi.waitFor(
      async () =>
        expect(await f.command(repo, undefined, "queued", "codex", "drive.status", {}, () => {})).toMatchObject({
          pending: 1,
        }),
      { timeout: 2500 },
    );
    await end?.();
    await new Promise((done) => setTimeout(done, 1300));
    expect(await room.counter()).toBe(1);
    result = room.grant;
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61000);
    try {
      runtime.mac!["schedule"](1);
      await vi.waitFor(() => expect(requests).toHaveLength(3));
    } finally {
      clock.mockRestore();
    }
    await vi.waitFor(async () => expect(await room.counter()).toBe(2), { timeout: 5000 });
    expect(read(join(dir, "note"))).toBe("pending");
  } finally {
    await room.close();
  }
}, 16000);

it.each([true, false])(
  "decides the handoff for both checkouts after the last turn (writes %s)",
  async (writes) => {
    const room = await projectRoom(),
      two = add("second");
    try {
      result = "offline";
      await runtime.configure(account);
      const f = driveFolders()!,
        dirs = [repo, two].map((path) => join(path, ".context/drive"));
      await f.open(null, repo);
      await f.open(null, two);
      const end = await f.begin(null, two, { chatId: "busy" });
      result = room.grant;
      await vi.waitFor(() => expect(runtime.mac!.suggestion({ repository: "123" })).toMatchObject({ project }), {
        timeout: 4000,
      });
      await f.open(null, repo);
      const owners = () => dirs.map((dir) => read(join(dir, ".zeros-drive")));
      expect(owners().every((id) => !id.startsWith("mac:"))).toBe(true);
      if (writes) writeFileSync(join(dirs[1], "MEMORY.md"), "private");
      await end?.();
      if (writes) {
        await f.open(null, repo);
        expect(owners().every((id) => !id.startsWith("mac:"))).toBe(true);
        expect(read(join(dirs[0], "MEMORY.md"))).toBe("private");
        expect(await room.counter()).toBe(1);
      } else {
        await vi.waitFor(() => expect(dirs.map((d) => read(join(d, "report")))).toEqual(["shared", "shared"]), {
          timeout: 4500,
        });
        expect(owners().every((id) => id.startsWith("mac:"))).toBe(true);
      }
    } finally {
      await room.close();
    }
  },
  13000,
);

it("includes a checkout opened before sign-in and keeps project delivery active during private attachment", async () => {
  const room = await projectRoom(),
    other = add("other");
  const { DriveMachine } = await import("@zeros/drive-machine");
  const attach = DriveMachine.prototype.attach;
  const active = new Map<string, () => boolean>();
  const states: boolean[] = [];
  const probe = vi.spyOn(DriveMachine.prototype, "attach").mockImplementation(function (
    this: InstanceType<typeof DriveMachine>,
    place,
  ) {
    if (place.key && place.active) {
      if (place.drive === drive) active.set(place.key, place.active);
      else if (active.has(place.key)) states.push(active.get(place.key)!());
    }
    return attach.call(this, place);
  });
  try {
    await runtime.configure();
    const folders = driveFolders()!;
    await folders.open(null, repo);
    const end = await folders.begin(null, other, { chatId: "local" });
    result = room.grant;
    await runtime.configure(account);
    await folders.open(null, repo);
    expect(read(join(repo, ".context/drive/.zeros-drive"))).not.toContain("mac:");
    await end?.();
    expect(states).toEqual([true, true]);
    await vi.waitFor(
      () =>
        expect([repo, other].map((root) => read(join(root, ".context/drive/report")))).toEqual(["shared", "shared"]),
      { timeout: 4500 },
    );
  } finally {
    probe.mockRestore();
    await room.close();
  }
}, 12000);
