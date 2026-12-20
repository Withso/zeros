// sync-repositories-v1: `zeros connect --cloud` mirrors a workspace of several repositories into one subfolder per
// repository, each with its own grant, and stops only the subfolder whose repository changed or cannot be mirrored.
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { runCliAccount } from "../../../cli-account";
import { runCloudCli } from "../../../cli-cloud";

const preview = "zd-1234abcd/12345678abcd";
if (process.platform === "win32") vi.setConfig({ testTimeout: 120_000 });
type Listed = { position: number; repository: string; repositoryId: string | null; folder: string | null };
const api: Listed = { position: 0, repository: "example/api", repositoryId: "42", folder: "api" };
const web: Listed = { position: 1, repository: "example/web", repositoryId: "43", folder: "web" };

async function fixture(initial: Listed[], options: { list?: "missing" | "hidden"; stopped?: string; single?: true } = {}) {
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), "cli-repositories-"));
  onTestFinished(() => rmSync(home, { force: true, recursive: true }));
  const lines: string[] = [];
  let now = 100;
  const account = randomUUID(), workspace = randomUUID(), folder = join(home, "mirror");
  const session = { providerSubject: "fixture", email: "tester@example.invalid", sessionId: "synthetic",
    accessToken: randomUUID(), refreshToken: randomUUID(), expiresAt: 300000, name: null, clientKind: "desktop" as const, authenticationMethod: null };
  const device = { deviceId: randomUUID(), registrationId: randomUUID(), instanceId: randomUUID() };
  const login = [Response.json({ device_code: randomUUID(), user_code: "ABCD-EFGH", verification_uri: "https://example.authkit.app/device", interval: 5, expires_in: 300 }),
    Response.json({ fixture: true })];
  const state = { layout: initial, round: 0, grants: [] as unknown[], closing: new Set<string>(), busy: new Set<string>() };
  const send = vi.fn(async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe("error");
    if (url.endsWith("/v1/me")) return Response.json({ user: { id: account } });
    if (!url.includes("/sync/")) return login.shift()!;
    expect(url).toContain("/v1/cloud-v2/workspaces/" + workspace + "/sync/");
    if (url.endsWith("/device")) return Response.json(device);
    if (url.endsWith("/disconnect")) return new Response(null, { status: 204 });
    expect(new Headers(init.headers).get("x-zeros-device-id")).toBe(device.deviceId);
    if (url.endsWith("/repositories")) {
      expect(init.method).toBe("GET");
      if (options.list === "missing") return Response.json({ error: { code: "not_found" } }, { status: 404 });
      if (options.list === "hidden") return Response.json({ error: { code: "sync_workspace_unavailable" } }, { status: 404 });
      return Response.json({ repositories: state.layout });
    }
    if (url.endsWith("/grant")) {
      const body = JSON.parse(String(init.body)) as { repository?: { position: number; repositoryId: string; folder: string } };
      state.grants.push(body);
      if (!body.repository && options.single) return Response.json({ url: "https://worker.example.test/", portAuth: "synthetic-auth-value",
        grant: "v1.single.signature", expiresAt: new Date(60000).toISOString() });
      if (!body.repository) return Response.json({ error: { code: "sync_unsupported" } }, { status: 409 });
      const { position, repositoryId, folder: name } = body.repository;
      if (!state.layout.some(entry => entry.position === position && entry.repositoryId === repositoryId && entry.folder === name))
        return Response.json({ error: { code: "sync_repository_changed" } }, { status: 409 });
      return Response.json({ url: "https://worker.example.test/", portAuth: "synthetic-auth-value", grant: `v1.${name}.signature`,
        expiresAt: new Date(60000).toISOString(), repository: body.repository });
    }
    throw new Error("unexpected network call");
  });
  // Each socket serves the repository its grant names: readme.txt holding "<folder> <round>".
  const dial = vi.fn((_url: string, _protocol: string, auth: Record<string, string>) => {
    const name = auth["X-Zeros-Worker-Auth"]!.split(".")[1]!;
    const bytes = Buffer.from(`${name} ${state.round}`);
    const entry = { path: "readme.txt", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), mode: 420, mtimeMs: 1 };
    const events = new EventEmitter();
    queueMicrotask(() => events.emit("open"));
    return Object.assign(events, {
      readyState: 1, close: () => { events.emit("close"); }, terminate: () => { events.emit("close"); },
      send: (raw: string) => {
        const req = JSON.parse(raw);
        if (state.closing.has(name)) { queueMicrotask(() => events.emit("close", 4009)); return; }
        const result = req.op === "sync.snapshot" ? (options.stopped === name ? { stopped: "too_many_files", seq: 0, epoch: randomUUID() }
          : { full: [entry], seq: state.round, epoch: randomUUID() })
          // A repository an agent keeps writing to: each read returns newer bytes than its inventory named.
          : { bytes: bytes.length, base64: (state.busy.has(name) ? Buffer.from(`${name} ${state.round}`.replace(/.$/, "x")) : bytes).toString("base64") };
        queueMicrotask(() => events.emit("message", JSON.stringify({ type: "WORKSPACE_RESPONSE", requestId: req.id, source: "engine", result }), false));
      },
    });
  });
  const deps = {
    home, send, out: (line: string) => lines.push(line), secret: async () => "synthetic phrase for tests",
    now: () => now, wait: async (ms: number) => { now += ms; }, dial,
    client: { verifyIssuedSession: vi.fn(async () => session),
      refresh: vi.fn(async () => ({ status: "active" as const, session: { ...session, expiresAt: 800000 } })) },
  };
  expect(await runCliAccount(["login", "--preview", preview], deps)).toBe(0);
  const args = (...extra: string[]) => ["connect", "--cloud", workspace, "--preview", preview, "--folder", folder, ...extra];
  const read = (...path: string[]) => readFileSync(join(folder, ...path), "utf8");
  const index = () => JSON.parse(read(".zeros-sync-project.json")) as { workspaceId: string; accountId: string; repositories: unknown[] };
  /** The mirror's sealed record, as the CLI login opens it. */
  const sealed = async () => {
    let record: unknown;
    const key = createHash("sha256").update(JSON.stringify([account, workspace, folder])).digest("hex");
    expect(await runCliAccount(["whoami", "--preview", preview], deps, async verified => {
      const held = verified.mirrorRecord(key);
      try { record = held.read(); } finally { held.release(); }
      return 0;
    })).toBe(0);
    return record as { metadata: string };
  };
  return { deps, args, folder, workspace, account, lines, state, read, index, sealed };
}

it("mirrors each repository into its own subfolder through its own grant, beside only the project index", async () => {
  const f = await fixture([api, web]);
  expect(await runCloudCli(f.args("--once"), f.deps)).toBe(0);
  expect(f.read("api", "readme.txt")).toBe("api 0");
  expect(f.read("web", "readme.txt")).toBe("web 0");
  expect(readdirSync(f.folder).sort()).toEqual([".zeros-sync-project.json", "api", "web"]);
  expect(f.index()).toEqual({ version: 1, workspaceId: f.workspace, accountId: f.account,
    repositories: [{ position: 0, repositoryId: "42", folder: "api" }, { position: 1, repositoryId: "43", folder: "web" }] });
  expect(f.state.grants).toEqual([{}, { repository: { position: 0, repositoryId: "42", folder: "api" } },
    { repository: { position: 1, repositoryId: "43", folder: "web" } }]);
  // Each subfolder's engine names its repository, so no other repository is ever synced into it.
  expect(JSON.parse(f.read("web", ".zeros-sync", "root.json"))).toMatchObject({ workspaceId: f.workspace, repositoryId: "43" });
  expect(f.lines).toContain("Cloud snapshot saved.");
});

it("stops only the subfolder whose repository changed, keeps it, and mirrors the repository's new folder", async () => {
  const f = await fixture([api, web]);
  const stop = new AbortController();
  const code = runCloudCli(f.args(), { ...f.deps, signal: stop.signal, wait: async () => {
    f.state.round++;
    // Round 1: the worker closes web's socket (its folder was renamed); the list names web-app from round 2.
    if (f.state.round === 1) f.state.closing.add("web");
    if (f.state.round === 2) { f.state.closing.clear(); f.state.layout = [api, { ...web, folder: "web-app" }]; }
    if (f.state.round >= 4) stop.abort();
  } });
  expect(await code).toBe(0);
  expect(f.lines).toContain('Stopped mirroring: "web", the repository changed in the workspace; its folder is kept.');
  // It moved, and is not reported as gone.
  expect(f.lines).toContain('Stopped mirroring: "web", the repository moved to "web-app"; its folder is kept.');
  expect(f.lines.join("\n")).not.toContain("no longer in the workspace");
  // api kept syncing every round; web keeps what it had; web-app is the repository's new subfolder.
  expect(f.read("api", "readme.txt")).toBe("api 3");
  expect(f.read("web", "readme.txt")).toBe("web 0");
  expect(f.read("web-app", "readme.txt")).toBe("web-app 3");
  expect(f.index().repositories).toEqual([{ position: 0, repositoryId: "42", folder: "api" }, { position: 1, repositoryId: "43", folder: "web" },
    { position: 1, repositoryId: "43", folder: "web-app" }]);
});

it("names each repository it cannot mirror and keeps syncing the others", async () => {
  const docs: Listed = { position: 2, repository: "example/docs", repositoryId: "44", folder: "docs" };
  const f = await fixture([api, { ...web, folder: null }, { position: 3, repository: "example/meta", repositoryId: "45", folder: ".zeros-meta" },
    { position: 4, repository: "example/api2", repositoryId: "46", folder: "API" }, docs], { stopped: "docs" });
  expect(await runCloudCli(f.args("--once"), f.deps)).toBe(1);
  expect(f.read("api", "readme.txt")).toBe("api 0");
  for (const line of ['Not mirrored: "example/web", it has no folder in the workspace yet.', 'Not mirrored: ".zeros-meta", its folder name is reserved.',
    'Not mirrored: "API", its folder name matches another repository\'s on this computer.', 'Not mirrored: "docs", the workspace\'s mirror is over its file limit.',
    "Cloud mirror incomplete. Check workspace limits, Git and unsupported files."]) expect(f.lines).toContain(line);
  expect(readdirSync(f.folder).sort()).toEqual([".zeros-sync-project.json", "api", "docs"]);
});

it("never syncs another repository into a subfolder it created for one", async () => {
  const f = await fixture([api, web]);
  expect(await runCloudCli(f.args("--once", "--remember"), f.deps)).toBe(0);
  // The web folder now names another repository: it is refused, its files untouched.
  f.state.layout = [api, { ...web, repositoryId: "99" }];
  f.state.round = 1;
  expect(await runCloudCli(f.args("--once", "--resume"), f.deps)).toBe(1);
  expect(f.lines).toContain('Not mirrored: "web", the folder holds another repository\'s files.');
  expect(f.read("web", "readme.txt")).toBe("web 0");
  expect(f.read("api", "readme.txt")).toBe("api 1");
});

it("resumes a mirror of several repositories from its sealed record, and refuses one whose subfolder metadata changed", async () => {
  const f = await fixture([api, web]);
  expect(await runCloudCli(f.args("--once", "--remember"), f.deps)).toBe(0);
  f.state.round = 1;
  expect(await runCloudCli(f.args("--once", "--resume"), f.deps)).toBe(0);
  expect(f.read("web", "readme.txt")).toBe("web 1");
  writeFileSync(join(f.folder, "web", ".zeros-sync", "state.json"), JSON.stringify({ version: 1, workspaceId: f.workspace, files: {} }));
  f.state.round = 2;
  expect(await runCloudCli(f.args("--once", "--resume"), f.deps)).toBe(1);
  expect(f.lines.at(-1)).toBe("Cloud mirror folder or metadata changed. Choose a new folder.");
  expect(f.read("web", "readme.txt")).toBe("web 1");
});

it("says clearly when this Zeros cannot list a workspace's repositories, and creates nothing", async () => {
  const f = await fixture([api, web], { list: "missing" });
  expect(await runCloudCli(f.args("--once"), f.deps)).toBe(1);
  expect(f.lines.at(-1)).toBe("Mirroring a workspace of several repositories isn't available yet.");
  expect(existsSync(f.folder)).toBe(false);
});

it("ends on a workspace hidden from this person, creating nothing, never as one this Zeros cannot list", async () => {
  const f = await fixture([api, web], { list: "hidden" });
  expect(await runCloudCli(f.args("--once"), f.deps)).toBe(1);
  expect(f.lines).toContain("Cloud sync access unavailable. Check workspace status and access.");
  expect(f.lines.join("\n")).not.toContain("isn't available yet");
  expect(existsSync(f.folder)).toBe(false);
});

it("stops syncing a repository that left the workspace, says so once, and never deletes its subfolder", async () => {
  const f = await fixture([api, web]);
  const stop = new AbortController();
  expect(await runCloudCli(f.args(), { ...f.deps, signal: stop.signal, wait: async () => {
    f.state.round++;
    if (f.state.round === 1) f.state.layout = [api];
    if (f.state.round >= 4) stop.abort();
  } })).toBe(0);
  expect(f.lines.filter(line => line.includes('"web"'))).toEqual(['Stopped mirroring: "web", no longer in the workspace; its folder is kept.']);
  expect(f.read("web", "readme.txt")).toBe("web 0");
  expect(f.read("api", "readme.txt")).toBe("api 3");
  expect(f.state.grants.filter(body => JSON.stringify(body).includes('"web"'))).toHaveLength(1);
});

it("refuses to resume a mirror whose project index was edited by hand", async () => {
  const f = await fixture([api, web]);
  expect(await runCloudCli(f.args("--once", "--remember"), f.deps)).toBe(0);
  const index = f.index();
  writeFileSync(join(f.folder, ".zeros-sync-project.json"), JSON.stringify({ ...index, repositories: index.repositories.slice(0, 1) }));
  f.state.round = 1;
  expect(await runCloudCli(f.args("--once", "--resume"), f.deps)).toBe(1);
  expect(f.lines.at(-1)).toBe("Cloud mirror folder or metadata changed. Choose a new folder.");
  expect(f.read("api", "readme.txt")).toBe("api 0");
});

/** The sealed metadata digest of a single repository's mirror exactly as main computes it (cli-cloud.ts before
 * sync-repositories-v1), so a record sealed by an earlier release resumes unchanged. */
function mainDigest(folder: string) {
  const meta = join(folder, ".zeros-sync"), hash = createHash("sha256");
  for (const name of ["root.json", "state.json"]) {
    if (!existsSync(join(meta, name)) && name === "state.json") { hash.update("-/"); continue; }
    const bytes = readFileSync(join(meta, name));
    hash.update(String(bytes.length) + "/").update(bytes);
  }
  return hash.digest("hex");
}

it("keeps a single repository's mirror exactly as before: no index, no subfolder, and the same sealed digest", async () => {
  const f = await fixture([], { single: true });
  expect(await runCloudCli(f.args("--once", "--remember"), f.deps)).toBe(0);
  expect(readdirSync(f.folder).sort()).toEqual([".zeros-sync", "readme.txt"]);
  expect(f.read("readme.txt")).toBe("single 0");
  expect(JSON.parse(f.read(".zeros-sync", "root.json"))).not.toHaveProperty("repositoryId");
  expect((await f.sealed()).metadata).toBe(mainDigest(f.folder));
  f.state.round = 1;
  expect(await runCloudCli(f.args("--once", "--resume"), f.deps)).toBe(0);
  expect(f.read("readme.txt")).toBe("single 1");
  expect((await f.sealed()).metadata).toBe(mainDigest(f.folder));
  expect(f.state.grants.every(body => JSON.stringify(body) === "{}")).toBe(true);
});

it("keeps syncing the other repositories while one keeps changing under its pull", async () => {
  const f = await fixture([api, web]);
  f.state.busy.add("api");
  const stop = new AbortController(), webAfter: string[] = [];
  expect(await runCloudCli(f.args(), { ...f.deps, signal: stop.signal, wait: async () => {
    webAfter.push(f.read("web", "readme.txt"));
    f.state.round++;
    if (f.state.round === 3) f.state.busy.clear();
    if (f.state.round >= 5) stop.abort();
  } })).toBe(0);
  // web reached each round's file in that round's pass, also while api was busy.
  expect(webAfter.slice(0, 3)).toEqual(["web 0", "web 1", "web 2"]);
  expect(f.read("api", "readme.txt")).toBe("api 4");
  expect(f.lines).not.toContain("Cloud mirror stopped. It stays connected for its next start.");
});

it("finishes the other repositories of a one-time snapshot before it exits for a busy one", async () => {
  const f = await fixture([api, web]);
  f.state.busy.add("api");
  expect(await runCloudCli(f.args("--once"), f.deps)).toBe(1);
  expect(f.read("web", "readme.txt")).toBe("web 0");
  expect(existsSync(join(f.folder, "api", "readme.txt"))).toBe(false);
});
