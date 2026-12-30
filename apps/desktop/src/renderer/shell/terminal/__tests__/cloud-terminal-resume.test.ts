import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { isCloudWorkspace, parseCloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";

const source = readFileSync(new URL("../terminal-session-view.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile("view.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declarations: string[] = [];
function collect(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && ["canResumeCloudTerminal", "spawn", "resumeAfterReconnect"].includes(node.name.text))
    declarations.push(`const ${node.getText(ast)};`);
  ts.forEachChild(node, collect);
}
collect(ast);
const code = ts.transpileModule(declarations.join("\n") + "\nglobalThis.actions = {spawn, resumeAfterReconnect};", {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const folder = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const RESUMED_LINE = "\r\n\x1b[2m--- Previous terminal session restored. Starting new shell... ---\x1b[0m";
function harness(cwd = folder, engine = "new-engine", visible = true, commandsRan = true) {
  const term = { write: vi.fn(), writeln: vi.fn(), focus: vi.fn() };
  const row: { id: string; resumePending?: boolean; adopting?: { output: string; gone?: true } } = { id: "shell", resumePending: true };
  const adopted = vi.fn(() => { row.adopting = undefined; });
  const context: any = {
    hostRef: { current: null }, captureDeferredFocus: () => () => false,
    term, sessionId: "shell", cwd, visible, visibleRef: { current: visible }, xtermRef: { current: term },
    attachInFlightRef: { current: false }, createdRef: { current: true }, spawnStartedRef: { current: true },
    reconnectPendingRef: { current: true }, exitedRef: { current: false }, restartBlockedRef: { current: false },
    engineInstanceRef: { current: "old-engine" }, cloudTerminalEngineId: () => engine,
    lastDimsRef: { current: { cols: 80, rows: 24 } }, agentLaunchedRef: { current: true }, restartOnKeyRef: { current: true },
    attachOnly: false, ephemeral: false, loginProvider: undefined, initialCommand: undefined, agentId: null, replayOnMiss: undefined,
    ptyTerminals: vi.fn(async () => []), ptyCreate: vi.fn(async () => ({ cols: 80, rows: 24, reattached: false })), ptyResize: vi.fn(),
    setReadPending: vi.fn(), setReadFailure: vi.fn(), setHasScrollback: vi.fn(), markExited: vi.fn(), markAlive: vi.fn(),
    useTerminalStore: { getState: () => ({ sessions: [row], adopted }) }, isCloudWorkspace, parseCloudWorkspaceKey, managed: true,
    cloudWorkspaceDocument: () => ({ status: "ready", capabilities: { canWrite: true }, deletedAt: null, error: null }),
    cloudCommandsRan: new Set(commandsRan ? ["shell"] : []), RESUMED_LINE,
    createOutputRef: { current: null }, localOutputRef: { current: undefined },
    keyboardRef: { current: { resetAfterOutput: vi.fn() } },
    isDirectPty: () => false, outputPositionRef: { current: null }, noteOutputPosition: vi.fn(),
    getTerminalScrollbackBytes: () => 5 * 1024 * 1024,
  };
  vm.runInNewContext(code, context);
  context.row = row;
  context.adopted = adopted;
  return context;
}
describe("cloud terminal resume", () => {
  it("starts a clean new shell after a stop when no command ran, without any resume line", async () => {
    const h = harness(folder, "new-engine", true, false);
    await h.actions.spawn(h.term, true);
    expect(h.ptyCreate).toHaveBeenCalledOnce(); expect(h.term.writeln).not.toHaveBeenCalled();
  });
  it("spawns a fresh shell in the existing cwd and writes one dim resume line after engine replacement", async () => {
    const h = harness(); await h.actions.spawn(h.term, true);
    expect(h.ptyCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: "shell", cwd: folder, scrollbackBytes: 5 * 1024 * 1024 }));
    expect(h.term.writeln).toHaveBeenCalledExactlyOnceWith(RESUMED_LINE);
    expect(h.markExited).not.toHaveBeenCalled(); expect(h.setReadFailure).not.toHaveBeenCalledWith(expect.any(Error));
    expect(h.keyboardRef.current.resetAfterOutput).toHaveBeenCalledBefore(h.ptyCreate);
  });
  it("keeps a same-engine closed shell exited without automatically recreating it", async () => {
    const h = harness(folder, "old-engine"); h.row.resumePending = false;
    await h.actions.spawn(h.term, true);
    expect(h.ptyCreate).not.toHaveBeenCalled(); expect(h.markExited).toHaveBeenCalledWith("shell");
  });
  it("keeps hidden retained terminals inert until shown", async () => {
    const h = harness(folder, "new-engine", false); h.actions.resumeAfterReconnect();
    await Promise.resolve(); expect(h.ptyTerminals).not.toHaveBeenCalled(); expect(h.ptyCreate).not.toHaveBeenCalled();
  });
  it.each(["Personal", "organization"])("preserves %s Local missing-shell reconnect behavior", async () => {
    const h = harness("/local/worktree"); await h.actions.spawn(h.term, true);
    expect(h.ptyCreate).not.toHaveBeenCalled(); expect(h.markExited).toHaveBeenCalledWith("shell");
    expect(h.term.writeln).toHaveBeenCalledWith(expect.stringContaining("press any key to restart"));
    expect(h.term.writeln).not.toHaveBeenCalledWith(RESUMED_LINE);
  });
  it("never respawns a missing cloud Run PTY as a shell", async () => {
    const h = harness(); h.attachOnly = true;
    const replay = "\x1b[>1uagent output";
    h.replayOnMiss = vi.fn(async () => replay);
    await h.actions.spawn(h.term, true);
    expect(h.ptyCreate).not.toHaveBeenCalled(); expect(h.markExited).toHaveBeenCalledWith("shell");
    expect(h.term.write).toHaveBeenCalledWith(replay);
    expect(h.keyboardRef.current.resetAfterOutput).toHaveBeenCalledAfter(h.term.write);
  });
  it("waits for compute readiness without a read, shell or error, then resumes after a shell-exit event", async () => {
    const h = harness(); const doc = { status: "waking", capabilities: { canWrite: true }, deletedAt: null, error: null };
    h.cloudWorkspaceDocument = () => doc; h.exitedRef.current = true;
    await h.actions.spawn(h.term, true);
    expect(h.ptyTerminals).not.toHaveBeenCalled(); expect(h.ptyCreate).not.toHaveBeenCalled(); expect(h.setReadFailure).not.toHaveBeenCalled();
    doc.status = "ready"; h.actions.resumeAfterReconnect();
    await vi.waitFor(() => expect(h.ptyCreate).toHaveBeenCalledOnce());
    expect(h.term.writeln).toHaveBeenCalledExactlyOnceWith(RESUMED_LINE);
  });
  it("reattaches a shell already resumed on another device without writing a second resume line", async () => {
    const h = harness(); h.ptyTerminals.mockResolvedValue([{ sessionId: "shell", exited: false }]);
    h.ptyCreate.mockResolvedValue({ cols: 80, rows: 24, reattached: true, replay: "Remote shell" });
    await h.actions.spawn(h.term, true);
    expect(h.ptyCreate).toHaveBeenCalledOnce(); expect(h.term.writeln).not.toHaveBeenCalled();
    expect(h.term.write).toHaveBeenCalledExactlyOnceWith("\x1bcRemote shell");
  });
  it.each(["hidden", "stopped", "archived", "access"])("does not create a resumed shell if the tab becomes %s during registry discovery", async cause => {
    const h = harness(); const doc = { status: "ready", capabilities: { canWrite: true }, deletedAt: null, error: null };
    h.cloudWorkspaceDocument = () => doc;
    let finish!: (terms: unknown[]) => void;
    h.ptyTerminals.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const pending = h.actions.spawn(h.term, true);
    if (cause === "hidden") h.visibleRef.current = false;
    else if (cause === "access") doc.capabilities.canWrite = false;
    else doc.status = cause;
    finish([]); await pending;
    expect(h.ptyCreate).not.toHaveBeenCalled(); expect(h.setReadFailure).not.toHaveBeenCalledWith(expect.any(Error));
  });
});

describe("cloud terminal restore", () => {
  it("asks the worker to restore a plain cloud shell and repaints its saved screen without a second resume line", async () => {
    const h = harness();
    h.ptyCreate.mockResolvedValue({ cols: 80, rows: 24, reattached: true, replay: "saved screen" });
    await h.actions.spawn(h.term, true);
    expect(h.ptyCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: "shell", cwd: folder, restore: true }));
    expect(h.term.write).toHaveBeenCalledExactlyOnceWith("\x1bcsaved screen"); expect(h.term.writeln).not.toHaveBeenCalled();
  });
  it.each([
    ["a Run or setup command", (h: any) => { h.initialCommand = "pnpm dev"; }],
    ["an agent terminal", (h: any) => { h.agentId = "claude"; }],
    // One-shots are only ever created fresh; a reconnect never resumes them.
    ["a one-shot terminal", (h: any) => { h.ephemeral = true; h.createdRef.current = false; }],
  ])("never asks to restore %s, whose launch must run again", async (_name, configure) => {
    const h = harness(); configure(h);
    await h.actions.spawn(h.term, h.createdRef.current);
    expect(h.ptyCreate).toHaveBeenCalledOnce();
    expect(h.ptyCreate.mock.calls[0][0]).not.toHaveProperty("restore");
  });
  it("never asks a Local engine to restore", async () => {
    const h = harness("/local/worktree"); h.createdRef.current = false;
    await h.actions.spawn(h.term, false);
    expect(h.ptyCreate).toHaveBeenCalledOnce();
    expect(h.ptyCreate.mock.calls[0][0]).not.toHaveProperty("restore");
  });
});

describe("cloud terminal resume races", () => {
  it("does not announce a restart when a peer wins between registry read and create", async () => {
    const h = harness();
    h.ptyCreate.mockResolvedValue({ cols: 80, rows: 24, reattached: true, replay: "Peer shell" });
    await h.actions.spawn(h.term, true);
    expect(h.term.writeln).not.toHaveBeenCalled();
  });
  it("does not consume a resume announcement when hidden during registry read", async () => {
    const h = harness();
    let release!: (terms: unknown[]) => void;
    h.ptyTerminals.mockReturnValue(new Promise(resolve => { release = resolve; }));
    const pending = h.actions.spawn(h.term, true);
    h.visibleRef.current = false;
    release([]);
    await pending;
    expect(h.ptyCreate).not.toHaveBeenCalled();
    expect(h.term.writeln).not.toHaveBeenCalled();
    expect(h.cloudCommandsRan.has("shell")).toBe(true);
  });
  it("writes the restored line before output the new shell produced during create", async () => {
    const h = harness();
    h.ptyCreate.mockImplementation(async () => { h.createOutputRef.current?.push({ data: "prompt$ " }); return { cols: 80, rows: 24, reattached: false }; });
    const order: string[] = [];
    h.term.writeln.mockImplementation((line: string) => order.push(line));
    h.term.write.mockImplementation((data: string) => order.push(data));
    await h.actions.spawn(h.term, true);
    expect(order).toEqual([RESUMED_LINE, "prompt$ "]);
  });
});

describe("a terminal that started with a command", () => {
  const adopting = (cwd: string, gone?: true) => {
    const h = harness(cwd);
    Object.assign(h.row, { resumePending: false, adopting: { output: "1 passed\r\n", ...(gone && { gone }) } });
    h.createdRef.current = false;
    h.reconnectPendingRef.current = false;
    return h;
  };
  it.each([folder, "/local/worktree"])("attaches to it once, with everything it printed (%s)", async cwd => {
    const h = adopting(cwd);
    h.ptyCreate.mockResolvedValue({ cols: 80, rows: 24, reattached: true, replay: "1 passed\r\n$ " });
    await h.actions.spawn(h.term, false);
    expect(h.ptyCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: "shell", cwd, show: true }));
    expect(h.ptyCreate.mock.calls[0][0]).not.toHaveProperty("restore");
    expect(h.adopted).toHaveBeenCalledExactlyOnceWith("shell");
    h.createdRef.current = false;
    await h.actions.spawn(h.term, false);
    expect(h.ptyCreate.mock.calls[1][0]).not.toHaveProperty("show");
  });
  it("shows what is left of one that ended in the meantime, and opens no other shell in its place", async () => {
    const h = adopting("/local/worktree");
    h.ptyCreate.mockResolvedValue({ missing: true });
    await h.actions.spawn(h.term, false);
    expect(h.ptyCreate).toHaveBeenCalledOnce();
    expect(h.term.write).toHaveBeenCalledWith("1 passed\r\n");
    expect(h.term.writeln).toHaveBeenCalledWith(expect.stringContaining("press any key to restart"));
    expect([h.markExited.mock.calls, h.adopted.mock.calls.length]).toEqual([[["shell"]], 1]);
  });
  it("doesn't ask for one that is known to be gone", async () => {
    const h = adopting(folder, true);
    await h.actions.spawn(h.term, false);
    expect(h.ptyCreate).not.toHaveBeenCalled();
    expect(h.term.write).toHaveBeenCalledWith("1 passed\r\n");
  });
  it("keeps asking for it while its engine doesn't answer", async () => {
    const h = adopting("/local/worktree");
    h.ptyCreate.mockRejectedValue(new Error("offline"));
    await h.actions.spawn(h.term, false);
    expect(h.row.adopting).toBeDefined();
  });
});
