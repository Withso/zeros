import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { callHostAdmin } from "../admin-channel";
import { hostProfileLayout } from "../profile";
import {
  cleanUpHostProcesses, connectController, createRequest, gitWorktrees, provisioned, remoteRequest, REPO_ROOT, spawnHostProcess, tempDir,
} from "./host-process-fixtures";

const GUARD = path.join(__dirname, "fixtures", "network-guard.cjs");
const CLI = path.join(REPO_ROOT, "apps", "desktop", "src", "cli.ts");
/** An origin no fetch could reach without DNS, so any attempt shows up as a lookup or an inet socket. */
const ORIGIN = "https://zeros-network-canary.invalid/repo.git";
const LINUX = process.platform === "linux";
const STRACE = LINUX && spawnSync("strace", ["-f", "-qq", "-e", "trace=none", "true"], { stdio: "ignore" }).status === 0;

afterEach(cleanUpHostProcesses);

interface Run {
  world: ReturnType<typeof provisioned>;
  networkLog: Array<{ kind: string; path?: string }>;
  /** Linux: socket inodes the host's process tree held mid-run, classified by /proc/net. */
  procSockets: { inet: string[]; unixListening: string[] } | null;
  workspacePath: string;
}

/** Linux only: every socket the process tree holds, by kind, from /proc. */
function procSocketsOf(rootPid: number): { inet: string[]; unixListening: string[] } {
  const pids = new Set<number>();
  const visit = (pid: number) => {
    if (pids.has(pid)) return;
    pids.add(pid);
    for (const task of fs.readdirSync(`/proc/${pid}/task`)) {
      const children = fs.readFileSync(`/proc/${pid}/task/${task}/children`, "utf8").trim();
      for (const child of children ? children.split(/\s+/) : []) visit(Number(child));
    }
  };
  visit(rootPid);
  const inodes = new Set<string>();
  for (const pid of pids) {
    for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) {
      try {
        const match = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(`/proc/${pid}/fd/${fd}`));
        if (match) inodes.add(match[1]);
      } catch {
        // The descriptor closed while it was being read.
      }
    }
  }
  const inet: string[] = [];
  for (const table of ["tcp", "tcp6", "udp", "udp6", "raw", "raw6"]) {
    let text: string;
    try {
      text = fs.readFileSync(`/proc/net/${table}`, "utf8");
    } catch (error) {
      // A kernel without IPv6 has no tcp6 or udp6 table.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const lines = text.trim().split("\n").slice(1);
    for (const line of lines) {
      const columns = line.trim().split(/\s+/);
      if (inodes.has(columns[9])) inet.push(`${table} ${columns[1]}`);
    }
  }
  const unixListening: string[] = [];
  for (const line of fs.readFileSync("/proc/net/unix", "utf8").trim().split("\n").slice(1)) {
    const [, , , flags, , , inode, socketPath] = line.trim().split(/\s+/);
    // __SO_ACCEPTCON: a listening socket.
    if (inodes.has(inode) && (parseInt(flags, 16) & 0x10000) !== 0) unixListening.push(socketPath ?? "");
  }
  return { inet, unixListening: unixListening.sort() };
}

/**
 * Runs `zeros host start` as a real process (optionally under `wrap`),
 * creates a workspace on a repository whose origin is an unreachable URL and
 * that carries setup automation, runs a fixture turn through its permission
 * and question to the end, and stops the host with SIGTERM.
 */
async function serveOneTurn(wrap: string[] = []): Promise<Run> {
  const world = provisioned({ origin: ORIGIN, automation: true });
  const log = path.join(world.t, "network.jsonl");
  fs.writeFileSync(log, "");
  const host = await spawnHostProcess(
    [...wrap, process.execPath, "--require", GUARD, "--import", "tsx", CLI, "host", "start", "--profile", world.profile],
    line => line.startsWith("Zeros host is running"),
    { env: { ...process.env, ZEROS_TEST_NETWORK_LOG: log } },
  );
  const layout = hostProfileLayout(world.profile);
  const status = await callHostAdmin(layout.root, { op: "status" });
  if (!status.ok || !("status" in status)) throw new Error("no status");
  const hostPid = status.status.pid;

  const { client, principal } = await connectController(status.status.controllerSocket!, world.identity, world.issued);
  expect((await client.call("resume", {})).ok).toBe(true);
  const created = await client.call("operate", createRequest(principal, randomUUID()));
  expect(created).toMatchObject({ ok: true });
  const workspaceId = (created.result as { workspaceId: string }).workspaceId;
  const destination = { kind: "workspace" as const, hostId: principal.hostId, workspaceId };
  const chatId = randomUUID();
  expect(await client.call("operate", remoteRequest(principal, "chats.upsert", destination, { chat: { chatId } }))).toMatchObject({ ok: true });
  expect(await client.call("operate", remoteRequest(principal, "AGENT_PROMPT", destination, { chatId, prompt: "fix it" }))).toMatchObject({ ok: true });

  let seen = 0;
  let answered = 0;
  for (let done = false; !done;) {
    await client.waitFor(() => client.events().length > seen, 10_000);
    for (const frame of client.events().slice(seen)) {
      seen += 1;
      const event = frame.event;
      if (event.kind === "done") done = true;
      if (event.kind !== "permission" && event.kind !== "question") continue;
      const answer = await client.call("answer", {
        request: {
          principal,
          answer: {
            destination: { hostId: principal.hostId, workspaceId: event.workspaceId },
            requestId: event.requestId, resolverEpoch: event.resolverEpoch, turnId: event.turnId, kind: event.kind,
          },
          response: event.kind === "permission" ? { decision: "allow" } : { text: "The first one." },
        },
      });
      expect(answer).toMatchObject({ ok: true });
      answered += 1;
    }
  }
  // The proof script's one permission needs Edit, which this grant lacks: the host never offers it and records a refusal.
  expect(answered).toBe(0);
  expect(client.events().map(frame => frame.event).filter(event => event.kind === "refused"))
    .toEqual([expect.objectContaining({ capability: "edit", reason: "capability-not-granted" })]);
  const procSockets = LINUX ? procSocketsOf(hostPid) : null;
  await client.close();

  process.kill(hostPid, "SIGTERM");
  expect(await host.exited).toBe(0);
  const [workspacePath] = gitWorktrees(world.repo);
  const networkLog = fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { kind: string; path?: string });
  return { world, networkLog, procSockets, workspacePath };
}

describe("a host process makes no network attempt", () => {
  it("serves a create and a fixture turn through Unix sockets only, ignoring repository automation", async () => {
    const run = await serveOneTurn();
    const layout = hostProfileLayout(run.world.profile);
    const controllerSocket = path.join(layout.runtimeDir, "remote", "controller.sock");
    const adminSocket = path.join(layout.runtimeDir, "admin", "admin.sock");

    // Node-level: nothing but the two private sockets was listened on, and no
    // inet connection, UDP socket or DNS lookup was attempted.
    expect(run.networkLog.filter(entry => entry.kind !== "unix-connect")).toEqual([
      expect.objectContaining({ kind: "unix-listen", path: controllerSocket }),
      expect.objectContaining({ kind: "unix-listen", path: adminSocket }),
    ]);
    // The only Unix connection the host process makes is the tsx loader's own
    // IPC in this development launch, never a socket of the host's choosing.
    for (const entry of run.networkLog.filter(item => item.kind === "unix-connect"))
      expect(entry.path).toMatch(/[/\\]tsx-[^/\\]+[/\\]\d+\.pipe$/);

    if (run.procSockets) {
      expect(run.procSockets.inet).toEqual([]);
      expect(run.procSockets.unixListening).toEqual([adminSocket, controllerSocket].sort());
    }

    // Automation stayed off: no setup script ran and the ignored file was not copied.
    expect(run.workspacePath).toBeDefined();
    expect(fs.existsSync(path.join(run.workspacePath, "SETUP_RAN"))).toBe(false);
    expect(fs.existsSync(path.join(run.workspacePath, ".env"))).toBe(false);
  }, 120_000);

  // Whole process tree, Git children included: needs strace (Linux). On macOS
  // and where ptrace is unavailable this is reported as skipped, not passed.
  it.skipIf(!STRACE)("shows no inet socket, connection or lookup in any process of the tree, Git included", async () => {
    const trace = path.join(tempDir("zh-strace-"), "trace.log");
    const run = await serveOneTurn(["strace", "-f", "-qq", "-e", "trace=socket,connect,bind,listen,sendto,sendmsg,execve", "-o", trace]);
    const log = fs.readFileSync(trace, "utf8");
    const layout = hostProfileLayout(run.world.profile);

    // The trace covered Git: at least one Git child ran under it.
    expect(log).toMatch(/execve\("[^"]*\/git"/);
    // No IPv4, IPv6 or raw packet socket was created by any process, at any time.
    expect(log.match(/\b(?:AF|PF)_(?:INET6?|PACKET)\b.*/g) ?? []).toEqual([]);
    // Netlink only as the route-table read Node's diagnostic report makes (getifaddrs): a local kernel query, not traffic.
    expect((log.match(/socket\(AF_NETLINK[^)]*\)/g) ?? []).filter(call => !call.includes("NETLINK_ROUTE"))).toEqual([]);
    expect((log.match(/sendto\([^\n]*/g) ?? []).filter(call => !/sa_family=AF_NETLINK/.test(call))).toEqual([]);
    // Unix sockets: bound only at the profile's two private sockets.
    const bound = [...log.matchAll(/bind\(\d+, \{sa_family=AF_UNIX, sun_path="([^"]+)"/g)].map(match => match[1]).sort();
    expect(bound).toEqual([path.join(layout.runtimeDir, "admin", "admin.sock"), path.join(layout.runtimeDir, "remote", "controller.sock")].sort());
    // Unix connections: the tsx loader's IPC in this development launch, and
    // glibc's name-service cache, which Git asks for user entries. Any request
    // to that cache would need a connection that succeeded; every one failed,
    // and no send other than the netlink read above happened at all.
    const connected = [...log.matchAll(/^\d+ +connect\(\d+, \{sa_family=AF_UNIX, sun_path="([^"]+)"\}, \d+\)\s*=\s*(.*)$/gm)]
      .map(match => ({ target: match[1], result: match[2] }));
    expect(connected.length).toBe((log.match(/connect\(\d+, \{sa_family=AF_UNIX/g) ?? []).length);
    for (const { target, result } of connected) {
      if (/[/\\]tsx-[^/\\]+[/\\]\d+\.pipe$/.test(target)) continue;
      expect({ target, result }).toEqual({ target: "/var/run/nscd/socket", result: expect.stringMatching(/^-1 E/) });
    }
    expect(log.match(/sendmsg\(.*/g) ?? []).toEqual([]);
  }, 120_000);
});
