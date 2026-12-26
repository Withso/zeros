import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostAgentsList } from "@zeros/protocol/remote-host-agents";
import { RemoteHostBridge, RemoteRefusedError, type RemoteHostCommands, type RemoteHostView } from "../remote-host-bridge";
import { onRemoteRouterChange, setRemoteRouter } from "../remote-router";

const HOST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", TERMINAL = "66666666-6666-4666-8666-000000000001", destination = { kind: "host", hostId: HOST };
const catalog = (...names: string[]) => ({ ok: true, result: { operations: names.map(operation => ({ operation, revision: 1, state: "available" })) } });
type Row = HostAgentsList["agents"][number];
const agent = (change: Partial<Row> = {}): Row => ({
  provider: "claude", installed: { version: "2.1.353", supported: true }, runtime: { source: "installed", version: "2.1.353", supported: true },
  signIn: "signed-out", allowed: true, unavailable: ["signed-out"], offered: true, ways: ["terminal"], ...change,
});
/** A computer just added: it has no repository, so its grant names none. */
const view = (change: Partial<RemoteHostView> = {}): RemoteHostView => ({
  hostId: HOST, name: "studio", hostKeyFingerprint: "SHA256:host", sshKeyFingerprint: null, lastSeen: null, repositoryLabels: {}, connected: true, state: null,
  grant: { repositories: {} }, pairing: "a".repeat(32), ...change,
});

let bridge: RemoteHostBridge, on = true, running = false, output = "", now = 1_000;
const operations = vi.fn(), read = vi.fn(), operate = vi.fn(), failed = vi.fn();
const frames: Record<string, unknown>[] = [];
const tell = (...hosts: RemoteHostView[]) => bridge.apply({ kind: "hosts", enabled: true, hosts });

beforeEach(() => {
  vi.useFakeTimers();
  [on, running, output, now, frames.length] = [true, false, "", 1_000, 0];
  failed.mockReset();
  operations.mockReset().mockResolvedValue(catalog("workspace.list", "hostAgents.list"));
  read.mockReset().mockImplementation(async (_host, operation, _destination, { after = 0 }) => {
    if (operation === "hostAgents.terminal") return running ? { ok: true, result: { terminalId: TERMINAL, output: output.slice(after), next: output.length, gap: false } } : { ok: false, reason: "failed" };
    return { ok: true, result: { checkedAt: 1, agents: [agent(running ? { signingIn: { by: "this-device-terminal", terminalId: TERMINAL } } : {})] } };
  });
  operate.mockReset().mockImplementation(async (_host, operation, _destination, { data }) => {
    if (operation === "hostAgents.signIn") [running, output] = [true, "Open this link\r\n"];
    if (operation === "hostAgents.write") output += data;
    if (operation === "hostAgents.signInCancel") { running = false; return { ok: true, result: { cancelled: true } }; }
    return { ok: true, result: { terminalId: TERMINAL } };
  });
  bridge = new RemoteHostBridge({ active: () => on, now: () => now, commands: { operations, read, operate, list: async () => ({ enabled: true, hosts: [] }) } as unknown as RemoteHostCommands });
  tell(view());
  setRemoteRouter(bridge);
});
onRemoteRouterChange(frame => { if (frame?.type === "PTY_DATA" || frame?.type === "PTY_EXIT") frames.push(frame); });
afterEach(() => { setRemoteRouter(null); bridge.close(); vi.useRealTimers(); });
const soon = () => vi.advanceTimersByTimeAsync(1_100);

it("asks a computer without a repository about its agents, and only about them", async () => {
  expect(await bridge.hostAgents.list(HOST)).toMatchObject({ agents: [{ provider: "claude" }] });
  expect(read).toHaveBeenCalledExactlyOnceWith(HOST, "hostAgents.list", destination, {});
  await bridge.hostAgents.list(HOST, true);
  expect(read).toHaveBeenLastCalledWith(HOST, "hostAgents.list", destination, { refresh: true });
  await expect(bridge.workspaces(HOST)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
  await expect(bridge.operate({ kind: "host", hostId: HOST }, "repository.prepare", {})).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
  expect(read).toHaveBeenCalledTimes(2);
  expect(operate).not.toHaveBeenCalled();
});

/** As `HostAdapter.operationCatalog` answers on a Mac opened through its own app. */
const mac = { ok: true, result: { operations: [{ operation: "hostAgents.list", revision: 1, state: "unavailable", reason: "not-on-this-placement" }] } };
it("asks about installations and its own command only a computer that knows them", async () => {
  operations.mockResolvedValue({ ok: true, result: { operations: [{ operation: "hostAgents.list", revision: 2, state: "available" }] } });
  await bridge.hostAgents.list(HOST);
  expect(read).toHaveBeenLastCalledWith(HOST, "hostAgents.list", destination, { installs: true });
  operations.mockResolvedValue({ ok: true, result: { operations: [{ operation: "hostAgents.list", revision: 3, state: "available" }] } });
  await bridge.hostAgents.list(HOST, true);
  expect(read).toHaveBeenLastCalledWith(HOST, "hostAgents.list", destination, { refresh: true, installs: true, command: true });
  await bridge.hostAgents.install(HOST, "claude");
  await bridge.hostAgents.cancelInstall(HOST, "claude");
  expect(operate.mock.calls).toEqual([[HOST, "hostAgents.install", destination, { provider: "claude" }], [HOST, "hostAgents.cancel", destination, { provider: "claude" }]]);
});

it.each([["an older computer", catalog("workspace.list"), "update"], ["one from before the catalog", { ok: false, reason: "not-available" }, "update"], ["a Mac opened through its own app", mac, "there"]])("asks %s nothing", async (_, answer, says) => {
  operations.mockResolvedValue(answer);
  expect(await bridge.hostAgents.list(HOST)).toBe(says);
  expect(read).not.toHaveBeenCalled();
});

it("doesn't take a computer that gave no answer for an older one", async () => {
  operations.mockResolvedValue({ ok: false, reason: "not-connected" });
  await expect(bridge.hostAgents.list(HOST)).rejects.toMatchObject({ reason: "not-connected" });
});

it.each<[string, () => void]>([
  ["offline", () => tell(view({ connected: false }))], ["past its limit", () => tell(view({ expired: true }))], ["with a grant that ran out", () => tell(view({ grant: { repositories: {}, expiresAt: 900 } }))],
  ["forgotten", () => tell()], ["with the feature off", () => { on = false; }],
])("sends a computer %s nothing about its agents", async (_, change) => {
  change();
  await expect(bridge.hostAgents.list(HOST)).rejects.toThrow();
  await expect(bridge.hostAgents.allow(HOST, "codex", false)).rejects.toThrow();
  await expect(bridge.hostAgents.startLink(HOST, "codex")).rejects.toThrow();
  expect([read, operate].flatMap(call => call.mock.calls)).toEqual([]);
});

it("says why the computer refused", async () => {
  operate.mockResolvedValue({ ok: false, reason: "failed", error: { code: "sign-in-busy", message: "" } });
  await expect(bridge.hostAgents.startLink(HOST, "codex")).rejects.toEqual(new RemoteRefusedError("sign-in-busy"));
});

it("says why a sign-in didn't start, and forgets it once closed", async () => {
  operate.mockResolvedValue({ ok: false, reason: "failed", error: { code: "sign-in-busy", message: "" } });
  const { sessionId, cwd } = bridge.terminals.signIn(HOST, "claude", failed);
  await expect(bridge.terminals.create(sessionId, cwd, { cols: 80, rows: 24 })).rejects.toThrow();
  expect(failed).toHaveBeenCalledExactlyOnceWith(new RemoteRefusedError("sign-in-busy"));
  expect(bridge.terminals.isSignIn(sessionId)).toBe(true);
  bridge.terminals.kill(sessionId);
  expect(bridge.terminals.isSignIn(sessionId)).toBe(false);
});

it("signs in through a terminal view on the computer itself, and ends the sign-in with it", async () => {
  const { sessionId, cwd } = bridge.terminals.signIn(HOST, "claude", failed), unwatch = bridge.terminals.watch(sessionId);
  await bridge.terminals.create(sessionId, cwd, { cols: 80, rows: 24 });
  bridge.terminals.write(sessionId, "code\r");
  bridge.terminals.resize(sessionId, { cols: 100, rows: 30 });
  await soon();
  expect(frames.map(frame => frame.data).join("")).toBe("Open this link\r\ncode\r");
  bridge.terminals.kill(sessionId);
  await soon();
  expect(operate.mock.calls).toEqual([
    [HOST, "hostAgents.signIn", destination, { provider: "claude", cols: 80, rows: 24 }], [HOST, "hostAgents.write", destination, { terminalId: TERMINAL, data: "code\r" }],
    [HOST, "hostAgents.resize", destination, { terminalId: TERMINAL, cols: 100, rows: 30 }], [HOST, "hostAgents.signInCancel", destination, { terminalId: TERMINAL }],
  ]);
  expect(read.mock.calls.every(([, operation]) => operation.startsWith("hostAgents."))).toBe(true);
  unwatch();
});

it("keeps a sign-in through a lost connection, and says when it is over", async () => {
  const { sessionId, cwd } = bridge.terminals.signIn(HOST, "claude", failed);
  bridge.terminals.watch(sessionId);
  await bridge.terminals.create(sessionId, cwd, { cols: 80, rows: 24 });
  await soon();
  tell(view({ connected: false }));
  read.mockClear();
  await soon();
  expect(read).not.toHaveBeenCalled();
  output += "Signed in\r\n";
  tell(view());
  await soon();
  expect(frames.map(frame => frame.data).join("")).toBe("Open this link\r\nSigned in\r\n");
  running = false;
  await soon();
  expect(frames.at(-1)).toMatchObject({ type: "PTY_EXIT", sessionId });
  expect(operate.mock.calls.map(([, operation]) => operation)).toEqual(["hostAgents.signIn"]);
});

it("drops a sign-in with the computer it was on", async () => {
  const { sessionId, cwd } = bridge.terminals.signIn(HOST, "claude", failed);
  bridge.terminals.watch(sessionId);
  await bridge.terminals.create(sessionId, cwd, { cols: 80, rows: 24 });
  await soon();
  tell();
  read.mockClear();
  await soon();
  expect(read).not.toHaveBeenCalled();
  expect(() => bridge.terminals.write(sessionId, "code\r")).toThrow();
});
