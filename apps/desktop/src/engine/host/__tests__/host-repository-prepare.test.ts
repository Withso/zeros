import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteCapability, RemoteGrant, RemotePrincipal } from "@zeros/protocol/remote-host";
import { HostAdminChannel } from "../admin-channel";
import { runHostCli } from "../cli";
import { hostGitPaths, hostProfileLayout } from "../profile";
import { composeHostServices, hostServeSteps, serveHost } from "../serve";
import type { HostAccessDirectory } from "../workspace-access";
import type { Client } from "../../transport/__tests__/remote-host-fixtures";
import {
  cleanUpHostProcesses, connectController, git, gitWorktrees, markFixtureProfile, remoteRequest, spawnHostProcess, stopAfterTest, tempDir,
} from "./host-process-fixtures";
import { gitServer, type GitServer } from "./git-http-fixture";
import { madeProfileRoot } from "./profile-fixtures";

const servers: GitServer[] = [];
const savedEnv = { ...process.env };
let t: string, remotes: string, folder: string, profile: string;

beforeEach(() => {
  t = tempDir("zprep-");
  remotes = path.join(t, "remotes");
  folder = path.join(t, "code");
  fs.mkdirSync(path.join(remotes, "org"), { recursive: true });
  madeProfileRoot(folder);
  profile = markFixtureProfile(path.join(t, "p"));
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()));
  for (const name of ["GIT_ASKPASS", "SSH_ASKPASS", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "PATH"]) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  await cleanUpHostProcesses();
});

/** A bare remote with one commit, and the seed it came from. */
function remote(name: string, change: (seed: string) => void = () => undefined): string {
  const seed = path.join(t, `seed-${name.replaceAll("/", "-")}`);
  fs.mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(seed, "README.md"), "x\n");
  change(seed);
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "x");
  const bare = path.join(remotes, `${name}.git`);
  git(t, "clone", "-q", "--bare", seed, bare);
  return bare;
}
/** Git's settings take a backslash for the start of something else. */
const inGit = (at: string) => at.replaceAll("\\", "/");
const fileUrl = (at: string) => pathToFileURL(at).href;
async function httpServer(options?: Parameters<typeof gitServer>[1]) {
  const server = await gitServer(remotes, options);
  servers.push(server);
  return server;
}

const PREPARED: RemoteCapability[] = ["read", "create-workspace"];
async function serve(options: { folder?: string | null } = {}) {
  const running = await serveHost(hostServeSteps({ root: profile }));
  stopAfterTest(() => running.stop());
  const { controllers, repositories } = running.services;
  if (options.folder !== null) repositories.preparations.setFolder(options.folder ?? folder);
  const connect = async (sources: string[] | null, granted: RemoteGrant["repositories"] = {}) => {
    const issued = controllers.issue({ repositories: granted, ...(sources ? { preparation: { sources, capabilities: PREPARED } } : {}) });
    return { ...issued, ...await admit(running.services.transport.socketPath!, running.profile.identity, issued) };
  };
  return { running, controllers, repositories, connect };
}
async function admit(socketPath: string, identity: { hostId: string; profileId: string }, issued: { controllerId: string; secret: string }) {
  const { client, principal } = await connectController(socketPath, identity, issued);
  const accepted = await client.call("read", { request: { principal, operation: "session.capabilities", params: { announce: ["repository-preparation"] } } });
  return { client, principal, accepted: (accepted as { result?: { accepted: string[] } }).result?.accepted };
}
const host = (principal: RemotePrincipal) => ({ kind: "host" as const, hostId: principal.hostId });
const prepareRequest = (principal: RemotePrincipal, source: string, extra: object = {}, operationId: string = randomUUID()) =>
  remoteRequest(principal, "repository.prepare", host(principal), { source, ...extra }, operationId);
type Session = { client: Client; principal: RemotePrincipal };
const prepare = async ({ client, principal }: Session, source: string, extra: object = {}) =>
  await client.call("operate", prepareRequest(principal, source, extra), 20_000) as Answer;
type Answer = { ok: boolean; reason?: string; replayed?: true; error?: { code: string; message: string }; result?: Record<string, unknown> };
const failure = (code: string) => ({ ok: false, reason: "failed", error: { code, message: expect.any(String) } });
/** Everything in the clone folder, hidden staging included. */
const left = () => fs.readdirSync(folder);

describe("preparing a repository on an empty host", () => {
  it("clones once, starts a workspace in it, and uses the same checkout from then on", async () => {
    const source = fileUrl(remote("org/web"));
    const { controllers, connect } = await serve();
    const a = await connect([fileUrl(path.join(remotes, "org"))]);
    expect(a.accepted).toEqual(["repository-preparation"]);

    const operationId = randomUUID();
    const sent = prepareRequest(a.principal, source, {}, operationId);
    const first = await a.client.call("operate", sent, 20_000) as Answer;
    expect(first).toEqual({ ok: true, result: { state: "ready", repositoryId: expect.stringMatching(/^web-[0-9a-f]{6}$/), origin: "cloned", capabilities: PREPARED } });
    const repositoryId = first.result!.repositoryId as string;
    expect(left()).toEqual([repositoryId]);
    expect(git(path.join(folder, repositoryId), "remote", "get-url", "origin")).toBe(source);
    expect(git(path.join(folder, repositoryId), "status", "--porcelain")).toBe("");

    // The answer may be lost: the same id is answered again and clones nothing.
    expect(await a.client.call("operate", sent, 20_000)).toEqual({ ...first, replayed: true });
    expect(await a.client.call("status", sent)).toEqual({ ok: true, result: { state: "succeeded", result: first.result } });
    expect(await prepare(a, source.replace(/\.git$/, "/"))).toEqual({ ok: true, result: { ...first.result, origin: "existing" } });
    expect(left()).toEqual([repositoryId]);

    expect(controllers.list()).toMatchObject([{ epoch: 1, prepared: [repositoryId], repositories: { [repositoryId]: PREPARED } }]);
    const created = await a.client.call("operate", remoteRequest(a.principal, "workspace.create", { kind: "repository", hostId: a.principal.hostId, repositoryId }), 20_000) as Answer;
    expect(created).toMatchObject({ ok: true, result: { workspaceId: expect.any(String) } });
    expect(gitWorktrees(path.join(folder, repositoryId))).toHaveLength(1);
  });

  it("clones a second checkout only on request and replays its receipt without a third", async () => {
    const source = fileUrl(remote("org/web"));
    const { connect } = await serve();
    const a = await connect([source]);
    const first = (await prepare(a, source)).result!.repositoryId as string;
    const original = path.join(folder, first, "mine.txt");
    fs.writeFileSync(original, "my changes");
    expect(await prepare(a, source, { cloneAgain: true, repositoryId: first })).toEqual({ ok: false, reason: "invalid-params" });
    const sent = prepareRequest(a.principal, source, { cloneAgain: true });
    const answer = await a.client.call("operate", sent, 20_000) as Answer;
    expect(answer).toMatchObject({ ok: true, result: { state: "ready", origin: "cloned", capabilities: PREPARED } });
    const second = answer.result!.repositoryId as string;
    expect(second).not.toBe(first);
    expect(await a.client.call("operate", sent, 20_000)).toEqual({ ...answer, replayed: true });
    expect(await prepare(a, source)).toMatchObject({ result: { state: "choose" } });
    expect(left().sort()).toEqual([first, second].sort());
    expect(fs.readFileSync(original, "utf8")).toBe("my changes");
    expect(git(path.join(folder, second), "status", "--porcelain")).toBe("");
    expect(git(path.join(folder, second), "remote", "get-url", "origin")).toBe(source);
  });

  it("is offered only to a controller given the permission, on a host whose owner chose a folder", async () => {
    const source = fileUrl(remote("org/web"));
    const { running, repositories, connect } = await serve({ folder: null });
    const early = await connect([fileUrl(remotes)]);
    expect(early.accepted).toEqual([]);
    expect(await prepare(early, source)).toEqual({ ok: false, reason: "not-available" });
    repositories.preparations.setFolder(folder);

    const local = path.join(t, "local");
    git(t, "clone", "-q", source, local);
    repositories.approve("web", local);
    const plain = await connect(null, { web: ["read", "create-workspace"] });
    expect(plain.accepted).toEqual([]);
    expect(await prepare(plain, source)).toEqual({ ok: false, reason: "not-available" });
    // Past the session's own check, the adapter refuses it before any receipt.
    const { request, params } = prepareRequest(plain.principal, source);
    expect(await running.services.adapter.operate(plain.principal, request, params)).toEqual({ ok: false, reason: "capability-not-granted", started: false });
    expect(running.profile.hostDb.prepare("SELECT COUNT(*) AS n FROM remote_receipts").get()).toEqual({ n: 0 });
    expect(left()).toEqual([]);
  });

  it("clones only from the owner's allowed addresses, each refusal naming what to do", async () => {
    const outside = fileUrl(remote("other/web"));
    fs.mkdirSync(path.join(remotes, "org-evil"));
    fs.renameSync(path.join(remotes, "other", "web.git"), path.join(remotes, "org-evil", "web.git"));
    const { connect } = await serve();
    const a = await connect([fileUrl(path.join(remotes, "org")), "https://git.example/org"]);
    for (const source of [
      outside, fileUrl(path.join(remotes, "org-evil", "web.git")), `${fileUrl(path.join(remotes, "org"))}/../org-evil/web.git`,
      "https://git.example/org-evil/web", "https://git.example/org/../other/web", "https://other.example/org/web",
      "http://git.example/org/web", "ext::touch${IFS}pwned", "fd::3", "git://git.example/org/web", "/srv/git/web",
    ]) expect(await prepare(a, source), source).toEqual(failure("repository-source-not-allowed"));
    const ssh = await prepare(a, "git@git.example:org/web.git");
    expect(ssh).toEqual(failure("repository-ssh-not-supported"));
    expect(ssh.error!.message).toMatch(/HTTPS/);
    expect(await prepare(a, "https://user:secret@git.example/org/web")).toEqual({ ok: false, reason: "invalid-params" });
    expect(left()).toEqual([]);
  });

  it("asks once when several of the controller's checkouts match, naming no other", async () => {
    const source = fileUrl(remote("org/web"));
    const { repositories, connect } = await serve();
    const checkout = (id: string, from = source) => {
      git(t, "clone", "-q", from, path.join(t, id));
      repositories.approve(id, path.join(t, id));
    };
    for (const id of ["one", "two", "hidden", "read-only"]) checkout(id);
    checkout("elsewhere", fileUrl(remote("org/api")));
    const granted = { one: PREPARED, two: PREPARED, elsewhere: PREPARED, "read-only": ["read"] as RemoteCapability[] };
    const a = await connect([fileUrl(remotes)], granted);
    const b = await connect([fileUrl(remotes)], granted);
    const choose = { ok: true, result: { state: "choose", choices: [{ repositoryId: "one", name: "one" }, { repositoryId: "two", name: "two" }] } };
    expect(await prepare(a, source)).toEqual(choose);
    const unknown = await prepare(a, source, { repositoryId: "nothing" });
    for (const repositoryId of ["hidden", "read-only", "elsewhere"]) expect(await prepare(a, source, { repositoryId })).toEqual(unknown);
    expect(unknown).toEqual(failure("repository-not-available"));
    expect(await prepare(a, source)).toEqual(choose);
    const two = { ok: true, result: { state: "ready", repositoryId: "two", origin: "existing", capabilities: PREPARED } };
    expect(await prepare(a, source, { repositoryId: "two" })).toEqual(two);
    expect(await prepare(a, source)).toEqual(two);
    // One controller's answer is its own.
    expect(await prepare(b, source)).toEqual(choose);
    repositories.retire("two");
    expect(await prepare(a, source)).toMatchObject({ result: { repositoryId: "one", origin: "existing" } });
    expect(left()).toEqual([]);
  });

  it.each(["organization", "personal"] as const)("clones nothing on a %s machine with an account directory: only what its administrator approved and placed", async kind => {
    const source = fileUrl(remote("org/web")), other = fileUrl(remote("org/api"));
    const access: HostAccessDirectory = {
      machine: { kind, id: kind === "personal" ? "account" : "organization" },
      member: (_controller, repositoryId) => repositoryId === "elsewhere" ? undefined
        : { accountId: "account", projectId: "project", otherWorkspaces: false, trustedMachine: true, capabilities: PREPARED },
      refusal: () => null, sharing: () => undefined,
      launchFacts: () => ({ machine: kind, person: { trusted: true, fullTerminal: false }, fullTerminalAccepted: false, isolatedTerminal: "none", owns: true, untrustedCanEdit: false }),
    };
    const steps = hostServeSteps({ root: profile });
    const running = await serveHost({ ...steps, composeServices: opened => composeHostServices(opened, { ...opened.identity, access }) });
    stopAfterTest(() => running.stop());
    const { adapter, controllers, repositories } = running.services;
    repositories.preparations.setFolder(folder);
    for (const id of ["web", "elsewhere"]) {
      git(t, "clone", "-q", source, path.join(t, id));
      repositories.approve(id, path.join(t, id));
    }
    const { controllerId } = controllers.issue({ repositories: { web: PREPARED, elsewhere: PREPARED }, preparation: { sources: [fileUrl(remotes)], capabilities: PREPARED } });
    const principal = { ...running.profile.identity, controllerId, grantEpoch: 1 };
    const operate = (address: string, extra: object = {}) => {
      const { request, params } = prepareRequest(principal, address, extra);
      return adapter.operate(principal, request, params);
    };
    expect(await operate(source)).toEqual({ ok: true, result: { state: "ready", repositoryId: "web", origin: "existing", capabilities: PREPARED } });
    expect(await operate(source, { cloneAgain: true })).toEqual(failure("repository-source-not-allowed"));
    expect(await operate(other)).toEqual(failure("repository-source-not-allowed"));
    expect(left()).toEqual([]);
  });

  it("offers a checkout cloned over SSH for its HTTPS address, and never one from another host or port", async () => {
    const { repositories, connect } = await serve();
    const checkout = (id: string, origin: string) => {
      const at = path.join(t, id);
      fs.mkdirSync(at);
      git(at, "init", "-q", "-b", "main");
      git(at, "commit", "-q", "--allow-empty", "-m", "x");
      git(at, "remote", "add", "origin", origin);
      repositories.approve(id, at);
      return PREPARED;
    };
    // Nothing answers at any of these: only a checkout already here can.
    const granted = { ssh: checkout("ssh", "git@localhost:org/web.git"), "ssh-port": checkout("ssh-port", "ssh://git@localhost:2222/org/web"), elsewhere: checkout("elsewhere", "git@other.example:org/web") };
    const a = await connect(["https://localhost/org"], granted);
    expect(await prepare(a, "https://localhost/org/web")).toEqual({ ok: true, result: { state: "ready", repositoryId: "ssh", origin: "existing", capabilities: PREPARED } });
    expect(await prepare(a, "git@localhost:org/web.git")).toEqual(failure("repository-ssh-not-supported"));
    const again = checkout("https", "https://localhost/org/web");
    const b = await connect(["https://localhost/org"], { ...granted, https: again });
    expect(await prepare(b, "https://localhost/org/web")).toMatchObject({ ok: true, result: { state: "choose", choices: [{ repositoryId: "https" }, { repositoryId: "ssh" }] } });
    expect(left()).toEqual([]);
  });

  it("gives another controller its own copy, and says nothing about the first", async () => {
    const source = fileUrl(remote("org/web"));
    const { connect } = await serve();
    const a = await connect([fileUrl(remotes)]);
    const b = await connect([fileUrl(remotes)]);
    const first = await prepare(a, source);
    const second = await prepare(b, source);
    expect(second).toMatchObject({ ok: true, result: { origin: "cloned" } });
    expect(second.result!.repositoryId).not.toBe(first.result!.repositoryId);
    const stolen = remoteRequest(b.principal, "workspace.create", { kind: "repository", hostId: b.principal.hostId, repositoryId: first.result!.repositoryId as string });
    expect(await b.client.call("operate", stolen)).toEqual({ ok: false, reason: "repository-not-granted" });
  });

  it("refuses shallow and empty repositories, and reuses no shallow checkout", async () => {
    const source = remote("org/web");
    git(path.join(t, "seed-org-web"), "commit", "-q", "--allow-empty", "-m", "y");
    git(path.join(t, "seed-org-web"), "push", "-q", source, "main");
    git(t, "clone", "-q", "--bare", "--depth", "1", fileUrl(source), path.join(remotes, "org", "shallow.git"));
    git(t, "init", "-q", "--bare", path.join(remotes, "org", "empty.git"));
    const { repositories, connect } = await serve();
    const a = await connect([fileUrl(remotes)]);
    for (const name of ["shallow", "empty"]) expect(await prepare(a, fileUrl(path.join(remotes, "org", `${name}.git`))), name).toEqual(failure("repository-incomplete"));
    expect(await prepare(a, fileUrl(path.join(remotes, "org", "missing.git")))).toEqual(failure("repository-source-not-allowed"));
    expect(left()).toEqual([]);

    git(t, "clone", "-q", "--depth", "1", fileUrl(source), path.join(t, "shallow-checkout"));
    repositories.approve("shallow-checkout", path.join(t, "shallow-checkout"));
    const b = await connect([fileUrl(remotes)], { "shallow-checkout": PREPARED });
    expect(await prepare(b, fileUrl(source))).toMatchObject({ ok: true, result: { origin: "cloned" } });
  });

  it("runs no hook, template or submodule of the repository or the host's configuration", async () => {
    const inner = remote("org/inner");
    const source = remote("org/web", seed => {
      git(seed, "-c", "protocol.file.allow=always", "submodule", "add", "-q", fileUrl(inner), "inner");
      fs.mkdirSync(path.join(seed, ".git-hooks"));
    });
    const { connect } = await serve();
    const template = path.join(t, "template"), marker = path.join(t, "ran");
    for (const at of [path.join(template, "hooks"), path.join(t, "hooks")]) {
      fs.mkdirSync(at, { recursive: true });
      fs.writeFileSync(path.join(at, "post-checkout"), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    }
    fs.writeFileSync(hostGitPaths(hostProfileLayout(profile)).globalConfig,
      `[init]\n\ttemplateDir = ${inGit(template)}\n[core]\n\thooksPath = ${inGit(path.join(t, "hooks"))}\n[submodule]\n\trecurse = true\n[protocol "file"]\n\tallow = always\n`);
    const a = await connect([fileUrl(remotes)]);
    const { result } = await prepare(a, fileUrl(source));
    const root = path.join(folder, result!.repositoryId as string);
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(path.join(root, ".git", "hooks"))).toBe(false);
    expect(fs.readdirSync(path.join(root, "inner"))).toEqual([]);
    expect(fs.existsSync(path.join(root, ".git", "modules"))).toBe(false);
  });
});

describe("preparing a repository over HTTP", () => {
  it("clones a public repository, and follows no redirect to another origin", async () => {
    remote("org/web");
    const origin = await httpServer(), elsewhere = await httpServer(), moved = await httpServer({ redirect: elsewhere.url });
    const { connect } = await serve();
    const a = await connect([`${origin.url}/org`, moved.url]);
    expect(await prepare(a, `${origin.url}/org/web`)).toMatchObject({ ok: true, result: { origin: "cloned" } });
    const [first] = left();
    expect(await prepare(a, `${moved.url}/org/web.git`)).toEqual(failure("repository-not-available"));
    expect(moved.requests.length).toBeGreaterThan(0);
    expect(elsewhere.requests).toEqual([]);
    expect(await prepare(a, `${origin.url}/org/missing`)).toEqual(failure("repository-not-available"));
    await origin.close();
    expect(await prepare(a, `${origin.url}/org/offline`)).toEqual(failure("repository-unreachable"));
    // Offline, what is already here is still found.
    expect(await prepare(a, `${origin.url}/org/web.git`)).toMatchObject({ ok: true, result: { repositoryId: first, origin: "existing" } });
    expect(left()).toEqual([first]);
  });

  it("clones an address its server only serves with .git, asking no other origin and once more at most", async () => {
    remote("org/web");
    const server = await httpServer({ addsGit: true }), elsewhere = await httpServer(), moved = await httpServer({ redirect: elsewhere.url });
    const { connect } = await serve();
    const a = await connect([`${server.url}/org`, moved.url]);
    const first = await prepare(a, `${server.url}/org/web`);
    expect(first).toMatchObject({ ok: true, result: { origin: "cloned" } });
    expect(await prepare(a, `${server.url}/org/web`)).toMatchObject({ ok: true, result: { repositoryId: first.result!.repositoryId, origin: "existing" } });
    expect(await prepare(a, `${server.url}/org/missing`)).toEqual(failure("repository-not-available"));
    expect(server.requests.filter(line => line.includes("missing"))).toEqual(["GET /org/missing/info/refs", "GET /org/missing.git/info/refs"]);
    expect(await prepare(a, `${moved.url}/org/web`)).toEqual(failure("repository-not-available"));
    expect(moved.requests).toHaveLength(2);
    expect(elsewhere.requests).toEqual([]);
    expect(left()).toHaveLength(1);
  });

  it("signs in only with what the owner put in the host's own Git configuration", async () => {
    remote("org/web");
    const login = { user: "fixture-user", password: "fixture-password" };
    const server = await httpServer({ login });
    const store = (at: string) => {
      fs.writeFileSync(at, `${server.url.replace("//", `//${login.user}:${login.password}@`)}\n`, { mode: 0o600 });
      return inGit(at);
    };
    // The account running the host could sign in every one of these ways.
    const helper = path.join(t, "ambient.sh");
    fs.writeFileSync(helper, `#!/bin/sh\ncase "$1" in Username*) echo ${login.user};; *) echo ${login.password};; esac\n`, { mode: 0o755 });
    Object.assign(process.env, {
      GIT_ASKPASS: helper, SSH_ASKPASS: helper, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "credential.helper",
      GIT_CONFIG_VALUE_0: `store --file=${store(path.join(t, "ambient-credentials"))}`,
    });
    const wrapped = path.join(t, "wrapped"), bin = path.join(t, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase " $* " in *" clone "*) touch '${wrapped}';; esac\nexec /usr/bin/git "$@"\n`, { mode: 0o755 });
    process.env.PATH = bin + path.delimiter + process.env.PATH;
    const { running, connect } = await serve();
    const a = await connect([server.url]);
    const refused = await prepare(a, `${server.url}/org/web`);
    expect(refused).toEqual(failure("repository-credentials-required"));
    expect(refused.error!.message).toMatch(/host's own Git configuration/);
    expect(fs.existsSync(wrapped)).toBe(false);
    expect(left()).toEqual([]);

    const git = hostGitPaths(hostProfileLayout(profile));
    fs.writeFileSync(git.globalConfig, `[credential]\n\thelper = store --file=${store(path.join(git.home, "credentials"))}\n`);
    const cloned = await prepare(a, `${server.url}/org/web`);
    expect(cloned).toMatchObject({ ok: true, result: { origin: "cloned" } });
    const config = fs.readFileSync(path.join(folder, cloned.result!.repositoryId as string, ".git", "config"), "utf8");
    const stored = running.profile.hostDb.prepare("SELECT outcome FROM remote_receipts").all();
    for (const text of [config, JSON.stringify([refused, cloned, stored])]) expect(text).not.toContain(login.password);
  });

  it("stops a clone its controller cancels, and only that controller can", async () => {
    remote("org/web");
    const server = await httpServer();
    const { connect } = await serve();
    const a = await connect([server.url]);
    const b = await connect([server.url]);
    const { held } = server.hold();
    const sent = prepareRequest(a.principal, `${server.url}/org/web`);
    const cloning = a.client.call("operate", sent, 20_000);
    await held;
    expect(await a.client.call("status", sent)).toEqual({ ok: true, result: { state: "accepted" } });
    expect(await a.client.call("operate", sent)).toEqual({ ok: false, reason: "outcome-unknown" });
    expect(await prepare(a, `${server.url}/org/web`)).toEqual(failure("repository-prepare-busy"));
    const cancel = ({ client, principal }: Session) =>
      client.call("operate", remoteRequest(principal, "repository.cancelPrepare", host(principal), { operationId: sent.request.operationId }));
    expect(await cancel(b)).toEqual({ ok: true, result: { cancelled: false } });
    expect(await cancel(a)).toEqual({ ok: true, result: { cancelled: true } });
    expect(await cloning).toEqual(failure("repository-prepare-cancelled"));
    expect(await cancel(a)).toEqual({ ok: true, result: { cancelled: false } });
    expect(left()).toEqual([]);
  });

  it("stops a clone whose address the owner stops allowing, and no other", async () => {
    remote("org/web");
    const server = await httpServer();
    const { controllers, connect } = await serve();
    const a = await connect([server.url, "https://git.example"]);
    const start = async () => {
      const gate = server.hold();
      const cloning = prepare(a, `${server.url}/org/web`);
      await gate.held;
      return { gate, cloning };
    };
    const stopped = await start();
    controllers.allowPreparation(a.controllerId, { sources: ["https://git.example"], capabilities: PREPARED });
    stopped.gate.release();
    expect(await stopped.cloning).toEqual(failure("repository-source-not-allowed"));
    expect(left()).toEqual([]);
    controllers.allowPreparation(a.controllerId, { sources: [server.url], capabilities: PREPARED });
    const kept = await start();
    controllers.allowPreparation(a.controllerId, { sources: [server.url, "https://git.example/other"], capabilities: PREPARED });
    kept.gate.release();
    expect(await kept.cloning).toMatchObject({ ok: true, result: { origin: "cloned" } });
  });

  it.each(["revoke", "withdrawPreparation"] as const)("keeps nothing when the owner's %s lands during the clone, even one that then finishes", async change => {
    remote("org/web");
    const server = await httpServer();
    const { running, controllers, repositories, connect } = await serve();
    git(t, "clone", "-q", path.join(remotes, "org", "web.git"), path.join(t, "api"));
    repositories.approve("api", path.join(t, "api"));
    const a = await connect([server.url], { api: ["read"] });
    const { held, release } = server.hold();
    const { request, params } = prepareRequest(a.principal, `${server.url}/org/web`);
    const cloning = running.services.adapter.operate(a.principal, request, params);
    await held;
    controllers[change](a.controllerId);
    release();
    expect(await cloning).toEqual({ ok: false, reason: change === "revoke" ? "revoked" : "capability-not-granted" });
    expect(left()).toEqual([]);
    expect(repositories.list().map(row => row.repositoryId)).toEqual(["api"]);
    expect(controllers.list()[0]).not.toHaveProperty("prepared");
  });

  it("ends a clone when the grant runs out, and when the host stops", async () => {
    remote("org/web");
    const server = await httpServer();
    const { running, controllers, connect } = await serve();
    const issued = controllers.issue({ repositories: {}, preparation: { sources: [server.url], capabilities: PREPARED }, expiresAt: Date.now() + 1_500 });
    const principal = { ...running.profile.identity, controllerId: issued.controllerId, grantEpoch: 1 };
    const first = server.hold();
    const { request, params } = prepareRequest(principal, `${server.url}/org/web`);
    const cloning = running.services.adapter.operate(principal, request, params);
    await first.held;
    expect(await cloning).toEqual({ ok: false, reason: "expired" });
    expect(left()).toEqual([]);

    const lasting = await connect([server.url]);
    const second = server.hold();
    const sent = prepareRequest(lasting.principal, `${server.url}/org/web`);
    lasting.client.send({ type: "operate", id: "clone", ...sent });
    await second.held;
    await running.stop();
    expect(left()).toEqual([]);
    const again = await serve();
    const { principal: same } = lasting;
    expect(await again.running.services.adapter.status(same, sent.request, sent.params)).toEqual({
      ok: true, result: { state: "failed", error: { code: "repository-prepare-cancelled", message: expect.any(String) } },
    });
  });

  it("removes what a killed host left, never clones for that id again, and prepares under a new one", async () => {
    remote("org/web");
    const server = await httpServer();
    const before = await serve();
    const issued = before.controllers.issue({ repositories: {}, preparation: { sources: [server.url], capabilities: PREPARED } });
    const { identity } = before.running.profile;
    await before.running.stop();

    let socketPath = "";
    const child = await spawnHostProcess([process.execPath, "--import", "tsx", path.join(__dirname, "fixtures", "host-crash-child.ts"), profile, "settled"], line => {
      if (!line.startsWith("{")) return false;
      socketPath = (JSON.parse(line) as { socketPath: string }).socketPath;
      return true;
    });
    const a = await admit(socketPath, identity, issued);
    const gate = server.hold();
    const sent = prepareRequest(a.principal, `${server.url}/org/web`);
    a.client.send({ type: "operate", id: "clone", ...sent });
    await gate.held;
    expect(left()).toEqual([`.zeros-preparing-${sent.request.operationId}`]);
    child.child.kill("SIGKILL");
    await child.exited;
    gate.release();
    // On Windows its Git still holds the folder until it notices.
    const unfinished = path.join(folder, left()[0]!);
    await vi.waitFor(() => { fs.renameSync(unfinished, `${unfinished}.free`); fs.renameSync(`${unfinished}.free`, unfinished); });
    const mine = path.join(folder, "mine");
    fs.mkdirSync(mine);

    const { running, repositories } = await serve();
    expect(left()).toEqual(["mine"]);
    expect(repositories.list()).toEqual([]);
    // The killed host's own Git may still finish its transfer. Only a new clone asks for the references.
    const clones = () => server.requests.filter(line => line.startsWith("GET")).length, begun = clones();
    const again = await admit(running.services.transport.socketPath!, identity, issued);
    expect(await again.client.call("operate", sent)).toEqual({ ok: false, reason: "outcome-unknown" });
    expect(clones()).toBe(begun);
    expect(await prepare(again, `${server.url}/org/web`)).toMatchObject({ ok: true, result: { origin: "cloned" } });
    expect(clones()).toBeGreaterThan(begun);
    expect(left()).toHaveLength(2);
  }, 60_000);
});

describe("changing the permission while a device works", () => {
  const WORKING: RemoteCapability[] = ["read", "create-workspace", "edit", "run-agent"];
  /** A device with its agent waiting for an answer in a repository it brought, and in one its owner granted. */
  async function working() {
    const source = fileUrl(remote("org/web"));
    const world = await serve();
    const { running, controllers, repositories } = world;
    git(t, "clone", "-q", source, path.join(t, "own"));
    repositories.approve("own", path.join(t, "own"));
    const terms = { sources: [fileUrl(path.join(remotes, "org"))], capabilities: WORKING };
    const issued = controllers.issue({ repositories: { own: WORKING }, preparation: terms });
    const { client, principal } = await connectController(running.services.transport.socketPath!, running.profile.identity, issued);
    const announce = ["repository-preparation", "grant-updates"];
    expect(await client.call("read", { request: { principal, operation: "session.capabilities", params: { announce } } })).toEqual({ ok: true, result: { accepted: announce } });
    expect(await client.call("resume", {})).toMatchObject({ ok: true });
    const operate = async (operation: string, destination: Parameters<typeof remoteRequest>[2], params: Record<string, unknown> = {}) =>
      await client.call("operate", remoteRequest(principal, operation, destination, params), 20_000) as Answer;
    const start = async (repositoryId: string) => {
      const { workspaceId } = (await operate("workspace.create", { kind: "repository", hostId: principal.hostId, repositoryId })).result as { workspaceId: string };
      const destination = { kind: "workspace" as const, hostId: principal.hostId, workspaceId }, chatId = randomUUID();
      expect(await operate("chats.upsert", destination, { chat: { chatId } })).toMatchObject({ ok: true });
      const { turnId } = (await operate("AGENT_PROMPT", destination, { chatId, prompt: "go" })).result as { turnId: string };
      const asked = (await client.waitFor(frame => frame.type === "event" && (frame.event as { kind: string; turnId: string }).kind === "permission" && (frame.event as { turnId: string }).turnId === turnId)).event as { requestId: string; resolverEpoch: number };
      const answer = () => client.call("answer", { request: { principal, answer: { destination: { hostId: principal.hostId, workspaceId }, requestId: asked.requestId, resolverEpoch: asked.resolverEpoch, turnId, kind: "permission" }, response: { decision: "allow" } } });
      const ended = () => running.profile.hostDb.prepare("SELECT body FROM host_transcript WHERE turn_id = ? AND kind = 'done'").get(turnId) as { body: string } | undefined;
      return { destination, chatId, turnId, answer, ended };
    };
    return { ...world, ...issued, client, principal, terms, source, operate, start };
  }
  const grants = (client: Client) => client.frames.filter(frame => frame.type === "grant") as unknown as Array<{ grant: { grantEpoch: number; repositories: Record<string, string[]> }; prepares: boolean }>;
  const bringing = async (w: Awaited<ReturnType<typeof working>>, name: string) => {
    const brought = await w.operate("repository.prepare", { kind: "host", hostId: w.principal.hostId }, { source: fileUrl(remote(`org/${name}`)) });
    expect(brought).toMatchObject({ ok: true, result: { origin: "cloned" } });
    return brought.result!.repositoryId as string;
  };

  it("leaves its agents, chats and repositories alone when an address is added or the terms are repeated", async () => {
    const w = await working();
    const app = await bringing(w, "app");
    const turn = await w.start(app);
    const seen = grants(w.client).length;
    w.controllers.allowPreparation(w.controllerId, w.terms);
    expect(grants(w.client)).toHaveLength(seen);
    w.controllers.allowPreparation(w.controllerId, { ...w.terms, sources: [...w.terms.sources, "https://git.example/team"] });
    await expect.poll(() => grants(w.client).length).toBe(seen + 1);
    expect(grants(w.client).at(-1)).toEqual({ type: "grant", grant: { grantEpoch: 1, repositories: { own: WORKING, [app]: WORKING } }, prepares: true });
    expect(turn.ended()).toBeUndefined();
    expect(await turn.answer()).toEqual({ ok: true, result: { answered: true } });
    await expect.poll(turn.ended).toEqual({ body: "end_turn" });
    expect(await w.operate("AGENT_PROMPT", turn.destination, { chatId: turn.chatId, prompt: "again" })).toMatchObject({ ok: true });
    expect(await w.operate("repository.prepare", { kind: "host", hostId: w.principal.hostId }, { source: fileUrl(path.join(remotes, "org", "app.git")) }))
      .toMatchObject({ ok: true, result: { repositoryId: app, origin: "existing" } });
    expect(left()).toEqual([app]);
  });

  it("ends its agents only in the repositories it loses, on the same connection and epoch", async () => {
    const w = await working();
    const app = await bringing(w, "app");
    const [lost, kept] = [await w.start(app), await w.start("own")];
    w.controllers.withdrawPreparation(w.controllerId);
    await expect.poll(lost.ended).toEqual({ body: "interrupted" });
    expect(kept.ended()).toBeUndefined();
    await expect.poll(() => grants(w.client).at(-1)).toEqual({ type: "grant", grant: { grantEpoch: 1, repositories: { own: WORKING } }, prepares: false });
    expect(await w.client.call("read", { request: { principal: w.principal, operation: "workspace.get", destination: lost.destination, params: {} } })).toMatchObject({ ok: false, reason: "repository-not-granted" });
    expect(await w.operate("AGENT_PROMPT", lost.destination, { chatId: lost.chatId, prompt: "again" })).toMatchObject({ ok: false, reason: "repository-not-granted" });
    expect(await w.operate("repository.prepare", { kind: "host", hostId: w.principal.hostId }, { source: w.source })).toEqual({ ok: false, reason: "not-available" });
    expect(await kept.answer()).toEqual({ ok: true, result: { answered: true } });
    // Given back, it can bring one again on the same connection.
    w.controllers.allowPreparation(w.controllerId, w.terms);
    await expect.poll(() => grants(w.client).at(-1)?.prepares).toBe(true);
    await bringing(w, "later");
  });

  it("ends every agent of a device it revokes", async () => {
    const w = await working();
    const turn = await w.start("own");
    const other = w.controllers.issue({ repositories: { own: WORKING } });
    const session = await connectController(w.running.services.transport.socketPath!, w.running.profile.identity, other);
    w.controllers.revoke(w.controllerId);
    await expect.poll(turn.ended).toEqual({ body: "interrupted" });
    expect(w.running.services.adapter.idleForUpdate()).toBe(true);
    expect(await session.client.call("read", { request: { principal: session.principal, operation: "workspace.get", destination: turn.destination, params: {} } })).toMatchObject({ ok: true });
  });

  it("takes the permission back at the owner's terminal after a repository was retired or moved", async () => {
    const w = await working();
    const app = await bringing(w, "app");
    fs.renameSync(path.join(t, "own"), path.join(t, "moved"));
    const channel = new HostAdminChannel({ profileRoot: w.running.profile.layout.root, runtimeDir: w.running.profile.layout.runtimeDir, admin: w.running.services.admin, status: () => ({}) as never });
    await channel.start();
    stopAfterTest(() => channel.stop());
    const out: string[] = [], err: string[] = [];
    const cli = (...args: string[]) => runHostCli(["preparation", ...args, "--profile", profile], { io: { out: line => out.push(line), err: line => err.push(line) } });
    expect(await cli("allow", w.controllerId, "--source", w.terms.sources[0]!, "--source", "https://git.example", "--grant", "read,create-workspace"), err.join()).toBe(0);
    expect(await cli("withdraw", w.controllerId), err.join()).toBe(0);
    expect(w.controllers.grant(w.controllerId)).toMatchObject({ epoch: 1, repositories: { own: WORKING } });
    expect(w.controllers.grant(w.controllerId)?.repositories).not.toHaveProperty(app);
    expect(await cli("withdraw", randomUUID())).toBe(1);
    expect(err.at(-1)).toMatch(/No controller/);
  });
});
