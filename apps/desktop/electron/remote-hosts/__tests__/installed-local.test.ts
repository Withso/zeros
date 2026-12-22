import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { hostProfileLayout } from "../../../src/engine/host/profile";
import { inspectProfileOwner } from "../../../src/engine/profile-owner";
import { hostServiceLabel, hostServiceSpec, launchdPlist, systemdUnit } from "../../../src/engine/host/service-definition";
import { accountControllerProfile } from "../controller-identity";
import { discoverLocalProfile } from "../local-carrier";
import { RemoteHostsEntitlements } from "../entitlement";
import { RemoteHostController } from "../controller";
import { controllerResources, directController } from "../direct-controller";
import { RemoteHostsService, type RemoteHostsEvent } from "../service";
import { fixtureSealing } from "./controller-fixtures";
import { installedDirectHost } from "./installed-direct-host";
import { waitConfirmed } from "./journey";

it.runIf(process.env.ZEROS_TEST_INSTALLED_LOCAL === "1")("attaches desktops to a CLI-owned profile and recovers its workspaces after an unexpected exit", async () => {
  const fixture = await installedDirectHost();
  const { folder, staging, node, profile, script, cli, terminal, git, repo } = fixture;
  const caller = { contents: 1, document: 1, appWindow: true };
  const services: RemoteHostsService[] = [];
  try {
    const status = () => JSON.parse(cli("host", "status", "--json")) as { profileId: string; hostId: string; bootId: string; pid: number };
    const { hostId, profileId, bootId, pid } = status();
    const label = hostServiceLabel(profileId);
    const mac = process.platform === "darwin";
    const dir = join(folder, mac ? "Library/LaunchAgents" : ".config/systemd/user");
    const file = join(dir, label + (mac ? ".plist" : ".service"));
    const definition = (mac ? launchdPlist : systemdUnit)(hostServiceSpec(profile, { profileId, node, launcher: script }));
    vi.stubEnv("HOME", folder);
    expect(existsSync(file)).toBe(false);
    expect(discoverLocalProfile()).toBe(profileId);
    const sealing = fixtureSealing();
    const ownerAccount = randomUUID();
    const open = async (name: string, account = ownerAccount) => {
      const home = join(staging, name);
      // This test types every code itself.
      const controller = new RemoteHostController({ ...controllerResources(home, account, sealing), localOwner: undefined });
      const events: RemoteHostsEvent[] = [];
      const identity = { account, session: randomUUID() };
      const authorizer = new RemoteHostsEntitlements({
        api: () => "https://example.invalid",
        lookup: async () => ({ accountId: account, staffRole: "developer" }),
      });
      const app = new RemoteHostsService({
        controller: id => controller.ownsAccount(id) ? controller : null,
        authorizer, identity: () => identity, emit: (_, event) => events.push(event),
      });
      services.push(app);
      expect(app.setEnabled(caller, true)).toEqual({ enabled: false, reason: "entitlement-unknown" });
      await authorizer.ensure(identity);
      expect(app.setEnabled(caller, true)).toEqual({ enabled: true });
      return { home, app, controller, events };
    };
    const pair = async ({ app, events }: Awaited<ReturnType<typeof open>>, grants: string, ...args: string[]) => {
      const { pairingId } = app.startPairing(caller, { carrier: "local", discover: true, controllerName: "Desktop" });
      const step = () => events.find(e => e.kind === "pairing" && e.pairingId === pairingId && e.progress.step !== "connecting");
      await expect.poll(step, { timeout: 5000 }).toBeDefined();
      const shown = step();
      expect(shown).toMatchObject({ kind: "pairing", progress: { step: "confirm-code" } });
      if (shown?.kind !== "pairing" || shown.progress.step !== "confirm-code") throw new Error("No pairing code");
      expect(app.answerPairing(caller, pairingId!, true)).toEqual({ ok: true });
      await waitConfirmed(profile);
      const approve = terminal(["connect", shown.progress.code.code, ...args], [["Capabilities for web", grants], ["Type yes to approve", "yes"]]);
      expect(await approve.exit).toBe(0);
      await expect.poll(() => app.hosts(caller).hosts).toMatchObject([{ hostId, carrier: "local", sshKeyFingerprint: null }]);
      expect(await app.connect(caller, hostId)).toMatchObject({ ok: true });
    };
    const first = await open("first");
    expect(await first.controller.pairRelay({
      label: "Host", source: "copied-text", invitation: {}, controllerName: "Desktop", confirmCode: async () => true,
    })).toEqual({ ok: false, reason: "not-available" });
    const wrong = randomUUID();
    const extra = join(dir, hostServiceLabel(wrong) + (mac ? ".plist" : ".service"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(extra, definition.replaceAll(profileId, wrong));
    const discover = { carrier: "local", discover: true, controllerName: "Desktop" } as const;
    expect(first.app.startPairing(caller, discover)).toEqual({ ok: false, reason: "profile-required" });
    const mismatch = first.app.startPairing(caller, { carrier: "local", profileId: wrong, controllerName: "Desktop" });
    await expect.poll(() => first.events.find(e => e.kind === "pairing" && e.pairingId === mismatch.pairingId && e.progress.step === "failed"))
      .toMatchObject({ progress: { reason: "wrong-profile" } });
    expect(first.controller.paired()).toEqual([]);
    unlinkSync(extra);
    await pair(first, "read edit create-workspace run-agent terminal");
    const created = await first.app.operate(caller, hostId, "workspace.create", { kind: "repository", hostId, repositoryId: "web" }, {});
    const { workspaceId } = created.result as { workspaceId: string };
    const dest = { kind: "workspace" as const, hostId, workspaceId };
    const chat = { chatId: randomUUID(), title: "Existing chat", agentId: "codex" };
    expect(await first.app.operate(caller, hostId, "chats.upsert", dest, { chat })).toMatchObject({ ok: true });
    const text = randomUUID();
    expect(await first.app.operate(caller, hostId, "checkout.create", dest, { path: "preserved.txt", text })).toMatchObject({ ok: true });
    first.app.contentsEnded(caller.contents);

    const writerDesktop = await open("editor");
    expect(writerDesktop.app.hosts(caller).hosts).toEqual([]);
    expect(await writerDesktop.app.connect(caller, hostId)).toMatchObject({ ok: false, reason: "not-paired" });
    await pair(writerDesktop, "read edit");
    expect(await writerDesktop.app.read(caller, hostId, "chats.list", dest, {})).toMatchObject({ result: { chats: [chat] } });
    expect(await writerDesktop.app.read(caller, hostId, "checkout.read", dest, { path: "preserved.txt" })).toMatchObject({ result: { text } });
    expect(await writerDesktop.app.operate(caller, hostId, "checkout.create", dest, { path: "authorized.txt", text }))
      .toMatchObject({ ok: true });
    writerDesktop.app.contentsEnded(caller.contents);
    const editor = await open("editor");
    expect(await editor.app.connect(caller, hostId)).toMatchObject({ ok: true });
    expect(await editor.app.read(caller, hostId, "checkout.read", dest, { path: "authorized.txt" })).toMatchObject({ result: { text } });
    editor.app.contentsEnded(caller.contents);
    expect(status()).toMatchObject({ hostId, profileId, pid, bootId });

    const desktop = await open("desktop");
    expect(desktop.app.hosts(caller).hosts).toEqual([]);
    await pair(desktop, "read");
    expect(desktop.events).toContainEqual(expect.objectContaining({
      kind: "sync", snapshot: expect.objectContaining({ workspaces: [expect.objectContaining({ workspaceId, chats: [expect.objectContaining(chat)] })] }),
    }));
    expect(JSON.stringify(desktop.events)).not.toContain(profile);
    expect(await desktop.app.read(caller, hostId, "checkout.read", dest, { path: "preserved.txt" })).toMatchObject({ result: { text } });
    expect(await desktop.app.operate(caller, hostId, "checkout.create", dest, { path: "denied.txt", text }))
      .toMatchObject({ ok: false, reason: "capability-not-granted" });
    expect(existsSync(join(repo, "preserved.txt"))).toBe(false);
    expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(2);
    expect(status()).toMatchObject({ bootId, pid });
    const store = accountControllerProfile(desktop.home, ownerAccount).hosts;
    expect(existsSync(store)).toBe(false);
    expect(readFileSync(store + ".local", "utf8")).not.toContain(profile);
    desktop.app.contentsEnded(caller.contents);
    const other = await open("desktop", randomUUID());
    expect(other.app.hosts(caller).hosts).toEqual([]);
    expect(await other.app.connect(caller, hostId)).toMatchObject({ ok: false, reason: "not-paired" });
    const reopened = await open("desktop");
    const liveDir = join(folder, ".zeros-host", "running");
    const registrations = readdirSync(liveDir);
    expect(registrations).toHaveLength(1);
    const registration = join(liveDir, registrations[0]!);
    renameSync(registration, registration + ".held");
    expect(await reopened.app.connect(caller, hostId)).toMatchObject({ ok: false });
    renameSync(registration + ".held", registration);
    expect(await reopened.app.connect(caller, hostId)).toMatchObject({ ok: true });
    cli("disconnect", reopened.controller.paired()[0]!.controllerId);
    await expect.poll(() => reopened.app.hosts(caller).hosts[0]?.state).toBe("access-revoked");
    const limited = await open("limited");
    await pair(limited, "read edit create-workspace", "--own-workspaces");
    expect(limited.events).toContainEqual(expect.objectContaining({
      kind: "sync", snapshot: expect.objectContaining({ workspaces: [] }),
    }));
    expect(await limited.app.read(caller, hostId, "checkout.read", dest, { path: "preserved.txt" }))
      .toMatchObject({ ok: false, reason: "unknown-workspace" });
    expect(await limited.app.operate(caller, hostId, "checkout.create", dest, { path: "hidden.txt", text }))
      .toMatchObject({ ok: false, reason: "unknown-workspace" });
    const owned = await limited.app.operate(caller, hostId, "workspace.create", { kind: "repository", hostId, repositoryId: "web" }, {});
    expect(owned.ok).toBe(true);
    const ownId = (owned.result as { workspaceId: string }).workspaceId;
    expect(ownId).not.toBe(workspaceId);
    expect(JSON.stringify(limited.events)).not.toContain(workspaceId);
    limited.app.contentsEnded(caller.contents);
    cli("host", "stop");
    expect(await fixture.host.exit).toBe(0);
    expect(existsSync(registration)).toBe(false);
    expect(discoverLocalProfile()).toBeNull();

    const checkLimits = () => {
      const id = limited.controller.paired()[0]!.controllerId;
      const row = cli("devices").split("\n").find(line => line.startsWith(id));
      expect(row).toContain("own workspaces only");
      const { grants } = JSON.parse(cli("host", "grants", "list", "--json")) as {
        grants: { controllerId: string; ownWorkspaces?: true }[];
      };
      expect(grants.filter(g => g.ownWorkspaces).map(g => g.controllerId)).toEqual([id]);
    };
    checkLimits();
    const restarted = await fixture.start();
    checkLimits();
    const regular = await open("first");
    expect(await regular.app.connect(caller, hostId)).toMatchObject({ ok: true });
    const rows = await regular.app.read(caller, hostId, "workspace.list", undefined, {});
    expect(rows).toMatchObject({ ok: true, result: { workspaces: expect.arrayContaining([
      expect.objectContaining({ workspaceId }), expect.objectContaining({ workspaceId: ownId }),
    ]) } });
    expect(await regular.app.read(caller, hostId, "checkout.read", dest, { path: "preserved.txt" })).toMatchObject({ result: { text } });
    const resumed = await open("limited");
    expect(await resumed.app.connect(caller, hostId)).toMatchObject({ ok: true });
    expect(await resumed.app.read(caller, hostId, "workspace.list", undefined, {}))
      .toMatchObject({ ok: true, result: { workspaces: [{ workspaceId: ownId }] } });
    expect(JSON.stringify(resumed.events)).not.toContain(workspaceId);

    const { dataDir, lockFile } = hostProfileLayout(profile);
    const owner = () => inspectProfileOwner(dataDir);
    const before = status();
    expect(before).toMatchObject({ hostId, profileId, pid: restarted.pid });
    const writer = owner();
    expect(writer).toMatchObject({ mode: "host", pid: restarted.pid });
    const contender = fixture.competingStart();
    await expect.poll(contender.busy, { timeout: 15_000 }).toBe(true);
    expect(await contender.exit).toBe(1);
    expect(contender.ready()).toBe(false);
    expect(status()).toMatchObject({ bootId: before.bootId, pid: restarted.pid });
    expect(owner()).toEqual(writer);

    const pairing = regular.app.hosts(caller).hosts[0]!.pairing;
    const bindings = cli("host", "workspaces", "list");
    const worktrees = git("worktree", "list", "--porcelain");
    const roots = worktrees.split("\n").filter(line => line.startsWith("worktree ")).map(line => line.slice("worktree ".length));
    expect(roots).toHaveLength(3);
    const original = roots.filter(root => existsSync(join(root, "preserved.txt")));
    expect(original).toHaveLength(1);
    expect(roots.filter(root => existsSync(join(root, "authorized.txt")))).toEqual(original);
    expect(readFileSync(join(original[0]!, "authorized.txt"), "utf8")).toBe(text);
    expect(roots.some(root => existsSync(join(root, "denied.txt")))).toBe(false);
    const renamed = { ...chat, title: randomUUID() };
    expect(await regular.app.operate(caller, hostId, "chats.upsert", dest, { chat: renamed }))
      .toMatchObject({ ok: true, result: { chat: renamed } });
    await restarted.crash();
    await expect.poll(() => regular.app.hosts(caller).hosts[0]?.connected).toBe(false);
    expect(await regular.app.connect(caller, hostId)).toMatchObject({ ok: false, reason: "not-connected" });
    expect(regular.app.hosts(caller).hosts).toMatchObject([{ hostId, pairing, carrier: "local", state: "host-not-running" }]);
    expect(await regular.app.operate(caller, hostId, "checkout.create", dest, { path: "offline.txt", text }))
      .toMatchObject({ ok: false, reason: "not-connected" });
    expect(owner()).toBeNull();
    expect(discoverLocalProfile()).toBeNull();

    regular.events.length = 0;
    const recovered = await fixture.start();
    const after = status();
    expect(after).toMatchObject({ hostId, profileId, pid: recovered.pid });
    expect(after.bootId).not.toBe(before.bootId);
    const nextWriter = owner();
    expect(nextWriter).toMatchObject({ mode: "host", pid: recovered.pid });
    expect(nextWriter?.bootId).not.toBe(writer?.bootId);
    expect(regular.app.hosts(caller).hosts[0]?.connected).toBe(false);
    expect(await regular.app.connect(caller, hostId)).toMatchObject({ ok: true });
    expect(regular.app.hosts(caller).hosts).toMatchObject([{ hostId, pairing, carrier: "local", connected: true }]);
    expect(regular.events.filter(event => event.kind === "sync")).toMatchObject([{
      hostId, mode: "resynced", snapshot: { workspaces: expect.arrayContaining([
        expect.objectContaining({ workspaceId, chats: [expect.objectContaining(renamed)] }),
        expect.objectContaining({ workspaceId: ownId }),
      ]) },
    }]);
    expect(await regular.app.read(caller, hostId, "chats.list", dest, {}))
      .toMatchObject({ ok: true, result: { chats: [renamed] } });
    expect(await regular.app.read(caller, hostId, "checkout.read", dest, { path: "preserved.txt" }))
      .toMatchObject({ ok: true, result: { text } });
    expect(cli("host", "workspaces", "list")).toBe(bindings);
    expect(git("worktree", "list", "--porcelain")).toBe(worktrees);
    for (const root of [...roots, regular.home]) expect(existsSync(join(root, "offline.txt"))).toBe(false);
    cli("host", "stop");
    expect(await recovered.exit).toBe(0);
    expect(existsSync(lockFile)).toBe(false);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(registration)).toBe(false);
    expect(owner()).toBeNull();
  } finally {
    for (const service of services) service.contentsEnded(caller.contents);
    vi.unstubAllEnvs();
    fixture.cleanup();
  }
}, 100000);

it.runIf(process.env.ZEROS_TEST_INSTALLED_LOCAL === "1")("opens a headless installation's work in a desktop installed later, without a code", async () => {
  const fixture = await installedDirectHost();
  const { folder, staging, profile, cli, repo } = fixture;
  const caller = { contents: 1, document: 1, appWindow: true };
  const services: RemoteHostsService[] = [];
  const sealing = fixtureSealing();
  const owner = randomUUID();
  vi.stubEnv("HOME", folder);
  const open = (name: string, account = owner, lookup = async () => ({ accountId: account, staffRole: "developer" as string | null })) => {
    const home = join(staging, name);
    const controller = directController(home, account, sealing);
    const identity = { account, session: randomUUID() };
    const authorizer = new RemoteHostsEntitlements({ api: () => "https://example.invalid", lookup });
    const events: RemoteHostsEvent[] = [];
    const app = new RemoteHostsService({
      controller: id => controller.ownsAccount(id) ? controller : null, authorizer, identity: () => identity, emit: (_, event) => events.push(event),
    });
    services.push(app);
    return { app, controller, events, enable: async () => { await authorizer.ensure(identity); return app.setEnabled(caller, true); } };
  };
  const connected = (desktop: ReturnType<typeof open>) => expect.poll(() => desktop.app.hosts(caller).hosts[0]?.connected, { timeout: 15_000 }).toBe(true);
  const settled = (desktop: ReturnType<typeof open>) => (desktop.app as unknown as { local: { done: Promise<void> } }).local.done;
  const grants = () => (JSON.parse(cli("host", "grants", "list", "--json")) as { grants: { controllerId: string; revokedAt?: number }[] }).grants;
  try {
    const { hostId, profileId } = JSON.parse(cli("host", "status", "--json")) as { hostId: string; profileId: string };
    const first = open("first");
    expect(await first.enable()).toEqual({ enabled: true });
    await connected(first);
    expect(first.app.hosts(caller).hosts).toMatchObject([{ hostId, carrier: "local", grant: { repositories: { web: expect.arrayContaining(["read", "terminal"]) } } }]);
    const created = await first.app.operate(caller, hostId, "workspace.create", { kind: "repository", hostId, repositoryId: "web" }, {});
    const { workspaceId } = created.result as { workspaceId: string };
    expect(grants()).toHaveLength(1);

    // A repository approved later is usable on the same connection.
    const second = join(folder, "second");
    execFileSync("git", ["clone", "-q", repo, second]);
    cli("host", "repositories", "approve", "docs", second);
    await expect.poll(() => Object.keys(first.app.hosts(caller).hosts[0]?.grant.repositories ?? {}).sort(), { timeout: 15_000 }).toEqual(["docs", "web"]);
    expect(await first.app.operate(caller, hostId, "workspace.create", { kind: "repository", hostId, repositoryId: "docs" }, {})).toMatchObject({ ok: true });
    expect(first.events.filter(event => event.kind === "sync")).toHaveLength(1);

    // The host stops and starts again: the same identities, and no second grant.
    cli("host", "stop");
    expect(await fixture.host.exit).toBe(0);
    await expect.poll(() => first.app.hosts(caller).hosts[0]?.state).toBe("host-not-running");
    const restarted = await fixture.start();
    await expect.poll(() => first.app.hosts(caller).hosts[0]?.connected, { timeout: 40_000 }).toBe(true);
    expect(await first.app.read(caller, hostId, "workspace.list", undefined, {})).toMatchObject({ result: { workspaces: expect.arrayContaining([expect.objectContaining({ workspaceId })]) } });
    first.app.contentsEnded(caller.contents);

    // The app starts again while its account cannot be reached.
    const offline = open("first", owner, async () => { throw new Error("offline"); });
    expect(await offline.enable()).toEqual({ enabled: true, reason: "entitlement-unknown" });
    await connected(offline);
    expect(offline.app.startPairing(caller, { carrier: "local", discover: true, controllerName: "Desktop" })).toEqual({ ok: false, reason: "entitlement-unknown" });
    expect(await offline.app.read(caller, hostId, "workspace.list", undefined, {})).toMatchObject({ result: { workspaces: expect.arrayContaining([expect.objectContaining({ workspaceId })]) } });
    offline.app.contentsEnded(caller.contents);
    const unpaired = open("unpaired", owner, async () => { throw new Error("offline"); });
    expect(await unpaired.enable()).toEqual({ enabled: false, reason: "entitlement-unknown" });

    const live = () => grants().filter(grant => grant.revokedAt === undefined).map(grant => grant.controllerId);
    const other = open("other", randomUUID());
    expect(await other.enable()).toEqual({ enabled: true });
    await settled(other);
    expect(other.app.hosts(caller)).toEqual({ enabled: true, hosts: [] });
    expect(other.controller.pendingPairings()).toEqual([]);
    other.app.contentsEnded(caller.contents);
    expect(live()).toHaveLength(1);

    // A reinstalled app, and one whose device key was lost, open the same work and end the grant they replace.
    const [before] = live();
    const fresh = open("fresh");
    await fresh.enable();
    await connected(fresh);
    expect(await fresh.app.read(caller, hostId, "workspace.list", undefined, {})).toMatchObject({ result: { workspaces: expect.arrayContaining([expect.objectContaining({ workspaceId })]) } });
    expect(live()).toHaveLength(1);
    expect(live()).not.toContain(before);
    fresh.app.contentsEnded(caller.contents);
    const { keys } = accountControllerProfile(join(staging, "fresh"), owner);
    for (const file of readdirSync(keys)) unlinkSync(join(keys, file));
    const [replaced] = live();
    const keyless = open("fresh");
    await keyless.enable();
    await connected(keyless);
    expect(live()).toHaveLength(1);
    expect(live()).not.toContain(replaced);

    // Forget is remembered by the app, and a revocation by the host.
    expect(keyless.app.forget(caller, hostId)).toEqual({ ok: true });
    keyless.app.contentsEnded(caller.contents);
    const forgotten = open("fresh");
    await forgotten.enable();
    await settled(forgotten);
    expect(forgotten.app.hosts(caller).hosts).toEqual([]);
    forgotten.app.contentsEnded(caller.contents);
    cli("disconnect", live()[0]!);
    const revoked = open("revoked");
    await revoked.enable();
    await settled(revoked);
    expect(revoked.app.hosts(caller).hosts).toEqual([]);
    expect(live()).toEqual([]);
    expect(discoverLocalProfile()).toBe(profileId);
    expect(existsSync(join(profile, "desktop-attachment"))).toBe(true);
    cli("host", "stop");
    expect(await restarted.exit).toBe(0);
  } finally {
    for (const service of services) service.contentsEnded(caller.contents);
    vi.unstubAllEnvs();
    fixture.cleanup();
  }
}, 100000);
