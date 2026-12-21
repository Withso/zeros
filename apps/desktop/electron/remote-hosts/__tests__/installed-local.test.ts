import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { hostServiceLabel, launchdPlist, systemdUnit } from "../../../src/engine/host/service-definition";
import { accountControllerProfile } from "../controller-identity";
import { internalController } from "../internal-controller";
import { RemoteHostsService, type RemoteHostsEvent } from "../service";
import { fixtureSealing } from "./controller-fixtures";
import { installedDirectHost } from "./installed-direct-host";
import { waitConfirmed } from "./journey";

it.runIf(process.env.ZEROS_TEST_INSTALLED_LOCAL === "1")("attaches a second desktop to a running registered profile without importing the workspace", async () => {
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
    mkdirSync(dir, { recursive: true });
    const definition = (mac ? launchdPlist : systemdUnit)({
      label, description: "Zeros host", program: node, workingDirectory: profile, logDirectory: join(profile, "logs"),
      args: ["--no-global-search-paths", script, "host", "service", "run", "--profile", profile],
    });
    writeFileSync(file, definition);
    vi.stubEnv("HOME", folder);
    const sealing = fixtureSealing();
    const open = (name: string, account = "owner") => {
      const home = join(staging, name);
      const controller = internalController(home, account, sealing, { port: 8765 });
      const events: RemoteHostsEvent[] = [];
      const app = new RemoteHostsService({
        controller: id => id === account ? controller : null,
        authorizer: { entitled: who => who.account === account },
        identity: () => ({ account, session: "one" }), emit: (_, event) => events.push(event),
      });
      services.push(app);
      expect(app.setEnabled(caller, true)).toEqual({ enabled: true });
      return { home, app, controller, events };
    };
    const pair = async ({ app, events }: ReturnType<typeof open>, grants: string, ...args: string[]) => {
      const { pairingId } = app.startPairing(caller, { carrier: "local", profileId, controllerName: "Desktop" });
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
    const first = open("first");
    const wrong = randomUUID();
    writeFileSync(join(dir, hostServiceLabel(wrong) + (mac ? ".plist" : ".service")), definition.replaceAll(profileId, wrong));
    const mismatch = first.app.startPairing(caller, { carrier: "local", profileId: wrong, controllerName: "Desktop" });
    await expect.poll(() => first.events.find(e => e.kind === "pairing" && e.pairingId === mismatch.pairingId && e.progress.step === "failed"))
      .toMatchObject({ progress: { reason: "wrong-profile" } });
    expect(first.controller.paired()).toEqual([]);
    await pair(first, "read edit create-workspace run-agent terminal");
    const created = await first.app.operate(caller, hostId, "workspace.create", { kind: "repository", hostId, repositoryId: "web" }, {});
    const { workspaceId } = created.result as { workspaceId: string };
    const dest = { kind: "workspace" as const, hostId, workspaceId };
    const chat = { chatId: randomUUID(), title: "Existing chat", agentId: "codex" };
    expect(await first.app.operate(caller, hostId, "chats.upsert", dest, { chat })).toMatchObject({ ok: true });
    const text = randomUUID();
    expect(await first.app.operate(caller, hostId, "checkout.create", dest, { path: "preserved.txt", text })).toMatchObject({ ok: true });
    first.app.contentsEnded(caller.contents);

    const desktop = open("desktop");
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
    const store = accountControllerProfile(desktop.home, "owner").hosts;
    expect(existsSync(store)).toBe(false);
    expect(readFileSync(store + ".local", "utf8")).not.toContain(profile);
    desktop.app.contentsEnded(caller.contents);
    expect(open("desktop", "other").app.hosts(caller).hosts).toEqual([]);
    const reopened = open("desktop");
    unlinkSync(file);
    expect(await reopened.app.connect(caller, hostId)).toMatchObject({ ok: false });
    writeFileSync(file, definition);
    expect(await reopened.app.connect(caller, hostId)).toMatchObject({ ok: true });
    cli("disconnect", reopened.controller.paired()[0]!.controllerId);
    await expect.poll(() => reopened.app.hosts(caller).hosts[0]?.state).toBe("access-revoked");
    const limited = open("limited");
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
    const regular = open("first");
    expect(await regular.app.connect(caller, hostId)).toMatchObject({ ok: true });
    const rows = await regular.app.read(caller, hostId, "workspace.list", undefined, {});
    expect(rows).toMatchObject({ ok: true, result: { workspaces: expect.arrayContaining([
      expect.objectContaining({ workspaceId }), expect.objectContaining({ workspaceId: ownId }),
    ]) } });
    expect(await regular.app.read(caller, hostId, "checkout.read", dest, { path: "preserved.txt" })).toMatchObject({ result: { text } });
    const resumed = open("limited");
    expect(await resumed.app.connect(caller, hostId)).toMatchObject({ ok: true });
    expect(await resumed.app.read(caller, hostId, "workspace.list", undefined, {}))
      .toMatchObject({ ok: true, result: { workspaces: [{ workspaceId: ownId }] } });
    expect(JSON.stringify(resumed.events)).not.toContain(workspaceId);
    cli("host", "stop");
    expect(await restarted.exit).toBe(0);
  } finally {
    for (const service of services) service.contentsEnded(caller.contents);
    vi.unstubAllEnvs();
    fixture.cleanup();
  }
}, 100000);
