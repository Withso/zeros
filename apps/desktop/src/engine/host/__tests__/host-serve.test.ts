import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openHostStateDb } from "../host-db";
import {
  composeHostServices, HOST_SERVICES, serveHost,
  type ComposedHostServices, type HostServeProfile, type HostServeStep, type HostServeSteps,
} from "../serve";
import type { RemotePrincipal } from "@zeros/protocol/remote-host";
import {
  Client, FULL, HOST, PROFILE, ScriptedPort, startTurn, workspaceDestination, helloFrame, operation, repoDestination, settle, tempDir,
} from "../../transport/__tests__/remote-host-fixtures";
import { itDirectHost } from "./profile-fixtures";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

type Profile = HostServeProfile & { released: number; db: Database.Database };

function profileIn(dir: string): Profile {
  const runtimeDir = path.join(dir, "runtime");
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const bootId = randomUUID();
  const hostDb = openHostStateDb(path.join(dir, "host.db"), { bootId });
  const profile: Profile = {
    bootId, layout: { root: dir, runtimeDir }, hostDb, db: hostDb, released: 0, verify() {},
    release() {
      profile.released += 1;
      hostDb.close();
    },
  };
  return profile;
}

const socketPathOf = (profile: Profile) => path.join(profile.layout.runtimeDir, "remote", "controller.sock");

/** A folder an administrator can approve: the main checkout of a Git repository. */
function approvable(): string {
  const repo = tempDir("zrh-repo-");
  dirs.push(repo);
  execFileSync("git", ["init", "-q", repo], { env: { PATH: process.env.PATH ?? "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  return repo;
}

function gate() {
  let open!: () => void;
  let reached!: () => void;
  const opened = new Promise<void>(resolve => (open = resolve));
  const arrived = new Promise<void>(resolve => (reached = resolve));
  return { open, opened, reached, arrived };
}

function steps(dir: string, log: string[], change: Partial<HostServeSteps<Profile, ComposedHostServices>> = {}) {
  let profile: Profile | undefined;
  const port = new ScriptedPort();
  const base: HostServeSteps<Profile, ComposedHostServices> = {
    openProfile: () => (profile = profileIn(dir)),
    installChatWorkspaceResolver: () => log.push("resolver installed"),
    uninstallChatWorkspaceResolver: () => log.push("resolver removed"),
    recoverWorkspaceLifecycles: async () => {
      log.push("lifecycles recovered");
    },
    composeServices: opened => {
      const services = composeHostServices(opened, {
        hostId: HOST, profileId: PROFILE,
        createPort: (_repositories, emit) => {
          port.emit = emit;
          return port;
        },
      });
      const reconcile = services.adapter.reconcileReservations.bind(services.adapter);
      services.adapter.reconcileReservations = async () => {
        // Nothing is listening yet: reconciliation finishes before any controller can connect.
        log.push(fs.existsSync(socketPathOf(opened)) ? "socket already listening" : "socket not yet listening");
        await expect(Client.connect(socketPathOf(opened))).rejects.toThrow();
        const counts = await reconcile();
        log.push("reservations reconciled");
        return counts;
      };
      const start = services.transport.start.bind(services.transport);
      services.transport.start = async () => {
        log.push("controllers admitted");
        await start();
      };
      return services;
    },
    onStep: (step: HostServeStep) => log.push(`step:${step}`),
    ...change,
  };
  return { steps: base, profile: () => profile!, port };
}

describe("host serve", () => {
  itDirectHost("looks for new names while it runs, and no more once it has stopped", async () => {
    const dir = tempDir(), names = vi.fn(() => { throw new Error("The engine database is busy."); });
    dirs.push(dir);
    const { steps: base } = steps(dir, []);
    const running = await serveHost({ ...base, composeServices: profile => ({ ...base.composeServices(profile), names }) });
    await vi.waitFor(() => expect(names.mock.calls.length).toBeGreaterThan(1), { timeout: 5_000 });
    await running.stop();
    const looked = names.mock.calls.length;
    await new Promise(done => setTimeout(done, 1_200));
    expect(names).toHaveBeenCalledTimes(looked);
  }, 20_000);

  itDirectHost("says so before it takes up anything for anybody", async () => {
    const dir = tempDir(), log: string[] = [];
    dirs.push(dir);
    const { steps: base } = steps(dir, log, { beforeWork: () => { log.push("work begins"); } });
    const running = await serveHost({ ...base, composeServices: profile => {
      const services = base.composeServices(profile);
      services.adapter.recoverPrompts = () => { log.push("messages taken up"); };
      return services;
    } });
    expect(log.slice(log.indexOf("reservations reconciled"))).toEqual(["reservations reconciled", "work begins", "messages taken up", "step:admit-controllers", "controllers admitted"]);
    await running.stop();
  });

  itDirectHost("opens, installs the resolver, recovers lifecycles and reconciles before it admits a controller", async () => {
    const dir = tempDir();
    dirs.push(dir);
    const log: string[] = [];
    const built = steps(dir, log);
    const running = await serveHost(built.steps);
    expect(log).toEqual([
      "step:open-profile",
      "step:install-chat-resolver", "resolver installed",
      "step:recover-lifecycles", "lifecycles recovered",
      "step:compose-services",
      "step:reconcile-reservations", "socket not yet listening", "reservations reconciled",
      "step:admit-controllers", "controllers admitted",
    ]);
    expect(running.selection).toBe(HOST_SERVICES);

    // Now a controller the administrator issued, for a repository it approved, is admitted.
    const repo = approvable();
    expect(() => running.services.admin.issueController({ repositories: { web: FULL } })).toThrow(/approved repositories/);
    running.services.admin.approveRepository("web", repo);
    const issued = running.services.admin.issueController({ repositories: { web: FULL } });
    const client = await Client.connect(socketPathOf(built.profile()));
    client.send(helloFrame(issued.controllerId, issued.secret));
    await client.waitFor(frame => frame.type === "welcome");

    await running.stop();
    await client.done;
    expect(built.profile().released).toBe(1);
    expect(fs.existsSync(socketPathOf(built.profile()))).toBe(false);
    expect(log.at(-1)).toBe("resolver removed");
  });

  it("never listens when an earlier step fails, and releases the profile", async () => {
    for (const failing of ["recover", "reconcile"] as const) {
      const dir = tempDir();
      dirs.push(dir);
      const log: string[] = [];
      const built = steps(dir, log, failing === "recover"
        ? { recoverWorkspaceLifecycles: async () => { throw new Error("lifecycle journal unreadable"); } }
        : {});
      if (failing === "reconcile") {
        const compose = built.steps.composeServices;
        built.steps.composeServices = opened => {
          const services = compose(opened);
          services.adapter.reconcileReservations = async () => { throw new Error("engine unavailable"); };
          return services;
        };
      }
      await expect(serveHost(built.steps)).rejects.toThrow();
      expect(log, failing).not.toContain("controllers admitted");
      expect(log, failing).not.toContain("step:admit-controllers");
      expect(fs.existsSync(socketPathOf(built.profile())), failing).toBe(false);
      expect(built.profile().released, failing).toBe(1);
      expect(log.at(-1), failing).toBe("resolver removed");
    }
  });

  itDirectHost("drains an accepted create whose controller left before releasing the profile, and settles its receipt", async () => {
    const dir = tempDir();
    dirs.push(dir);
    const built = steps(dir, []);
    const creating = gate();
    const create = built.port.createWorkspace.bind(built.port);
    built.port.createWorkspace = async input => {
      creating.reached();
      await creating.opened;
      return create(input);
    };
    const running = await serveHost(built.steps);
    running.services.admin.approveRepository("web", approvable());
    const issued = running.services.admin.issueController({ repositories: { web: FULL } });
    const client = await Client.connect(socketPathOf(built.profile()));
    client.send(helloFrame(issued.controllerId, issued.secret));
    const welcome = await client.waitFor(frame => frame.type === "welcome");
    const request = operation(welcome.principal as RemotePrincipal, "workspace.create", repoDestination("web"), {});
    client.send({ type: "operate", id: "create", ...request });
    await creating.arrived;

    // The controller leaves, and two shutdowns race while the create is suspended.
    await client.close();
    const first = running.stop();
    const second = running.stop();
    await settle(50);
    expect(running.services.transport.outstandingRequests).toBe(1);
    expect(built.profile().released).toBe(0);
    expect(built.profile().hostDb.open).toBe(true);
    expect(fs.existsSync(socketPathOf(built.profile()))).toBe(false);

    creating.open();
    await Promise.all([first, second]);
    expect(built.profile().released).toBe(1);
    const db = openHostStateDb(path.join(dir, "host.db"), { bootId: randomUUID() });
    try {
      const receipt = db.prepare("SELECT state, boot_id FROM remote_receipts WHERE operation_id = ?").get(request.request.operationId) as { state: string; boot_id: string };
      expect(receipt).toEqual({ state: "succeeded", boot_id: built.profile().bootId });
      expect(db.prepare("SELECT COUNT(*) AS n FROM remote_workspace_bindings").get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });

  itDirectHost("waits for an expiry pass before releasing, and lets a failed release be retried", async () => {
    const dir = tempDir();
    dirs.push(dir);
    const sweeping = gate();
    const built = steps(dir, [], { expirySweepMs: 5 });
    const compose = built.steps.composeServices;
    built.steps.composeServices = opened => {
      const services = compose(opened);
      services.adapter.expirePending = async () => {
        sweeping.reached();
        await sweeping.opened;
        return 0;
      };
      return services;
    };
    const running = await serveHost(built.steps);
    await sweeping.arrived;
    const profile = built.profile();
    const release = profile.release.bind(profile);
    let failures = 1;
    let attempts = 0;
    profile.release = () => {
      attempts += 1;
      if (failures-- > 0) throw new Error("database close is uncertain");
      release();
    };

    const stopping = running.stop();
    await settle(30);
    // The expiry pass still runs: nothing is released under it.
    expect(attempts).toBe(0);
    sweeping.open();
    await expect(stopping).rejects.toThrow(/close is uncertain/);
    expect(profile.released).toBe(0);
    // Not marked stopped: the next stop releases for real.
    await running.stop();
    expect(profile.released).toBe(1);
    await running.stop();
    expect(attempts).toBe(2);
  });

  itDirectHost("selects only the controller socket: no TCP listener, MCP gateway, Cloud or relay", async () => {
    expect(HOST_SERVICES).toEqual({ controllerSocket: true, localTransport: false, mcpGateway: false, cloudTransport: false, legacyRelay: false });
    const sources = ["../serve.ts", "../../transport/remote-host.ts"].map(file => fs.readFileSync(path.join(__dirname, file), "utf8"));
    for (const source of sources) {
      expect(source).not.toMatch(/from "[^"]*transport\/local"|from "\.\/local"/);
      expect(source).not.toMatch(/from "[^"]*(mcp|gateway|cloud|relay)[^"]*"/i);
      expect(source).not.toMatch(/from "[^"]*zeros-engine"/);
      // Startup recovery is the host's verified path, never desktop lifecycle recovery.
      expect(source).not.toMatch(/reconcileInterruptedWorkspaceLifecycles/);
    }

    const listens: unknown[][] = [];
    const original = net.Server.prototype.listen;
    vi.spyOn(net.Server.prototype, "listen").mockImplementation(function (this: net.Server, ...args: unknown[]) {
      listens.push(args);
      return (original as (...a: unknown[]) => net.Server).apply(this, args);
    });
    const before = listeningTcpSockets();
    const dir = tempDir();
    dirs.push(dir);
    const built = steps(dir, []);
    const running = await serveHost(built.steps);
    await settle();
    const during = listeningTcpSockets();
    await running.stop();

    expect(listens).toHaveLength(1);
    expect(listens[0][0]).toBe(socketPathOf(built.profile()));
    expect(listens.every(args => typeof args[0] === "string" && (args[0] as string).startsWith(built.profile().layout.runtimeDir))).toBe(true);
    if (during !== null && before !== null) expect([...during].filter(inode => !before.has(inode))).toEqual([]);
  });
});

/** Linux only: inodes of TCP sockets this process is listening on, or null where /proc is not available. */
function listeningTcpSockets(): Set<string> | null {
  if (!fs.existsSync("/proc/self/fd") || !fs.existsSync("/proc/net/tcp")) return null;
  const listening = new Set<string>();
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, "utf8").split("\n").slice(1)) {
      const columns = line.trim().split(/\s+/);
      if (columns[3] === "0A") listening.add(columns[9]);
    }
  }
  const owned = new Set<string>();
  for (const fd of fs.readdirSync("/proc/self/fd")) {
    try {
      const match = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(`/proc/self/fd/${fd}`));
      if (match && listening.has(match[1])) owned.add(match[1]);
    } catch {
      // The descriptor closed while listing.
    }
  }
  return owned;
}

itDirectHost("enables the durable queue for unenrolled devices only on sessions speaking authority", async () => {
  const dir = tempDir();
  dirs.push(dir);
  const built = steps(dir, []);
  const running = await serveHost(built.steps);
  const { admin } = running.services;
  const clients: Client[] = [];
  try {
    admin.approveRepository("web", approvable());
    async function connect() {
      const issued = admin.issueController({ repositories: { web: FULL } });
      const client = await Client.connect(socketPathOf(built.profile()));
      clients.push(client);
      client.send(helloFrame(issued.controllerId, issued.secret));
      const principal = (await client.waitFor(frame => frame.type === "welcome")).principal as RemotePrincipal;
      const capabilities = await client.call("read", { request: { principal, operation: "session.capabilities", params: { announce: ["authority"] } } });
      expect(capabilities.result).toEqual({ accepted: ["authority"] });
      expect(await client.waitFor(frame => frame.type === "access")).toMatchObject({ machine: null, account: null });
      await client.call("resume", {});
      return { client, principal };
    }
    const first = await connect(), other = await connect();
    const { workspaceId, chatId, turnId } = await startTurn(first.client, first.principal, "web");
    const dest = workspaceDestination(workspaceId);
    const waiting = operation(other.principal, "AGENT_PROMPT", dest, { chatId, prompt: "wait" });
    expect(await other.client.call("operate", waiting)).toMatchObject({ result: { state: "queued" } });
    expect(await other.client.call("operate", operation(other.principal, "AGENT_CANCEL", dest, { chatId, turnId })))
      .toMatchObject({ result: { cancelled: true } });
    const sent = { controllerId: other.principal.controllerId, accountId: null };
    expect(await first.client.call("read", { request: { principal: first.principal, operation: "chats.queue", destination: dest, params: { chatId } } }))
      .toMatchObject({ result: { waiting: [{ sender: sent }], paused: { reason: "stopped", by: sent } } });
    expect(await other.client.call("operate", operation(other.principal, "AGENT_PROMPT", dest, { chatId, prompt: "first" })))
      .toMatchObject({ result: { state: "started" } });
    await settle();
    expect(first.client.events().map(e => e.event)).toContainEqual(expect.objectContaining({ kind: "message", text: "first",
      state: "running", sender: expect.objectContaining(sent) }));
    expect(built.profile().db.prepare("SELECT sender_account FROM host_transcript_senders").all()).toEqual([{ sender_account: null }, { sender_account: null }]);
  } finally {
    await Promise.all(clients.map(client => client.close()));
    await running.stop();
  }
});
