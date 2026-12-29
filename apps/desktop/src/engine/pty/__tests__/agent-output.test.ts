import { describe, expect, it, vi } from "vitest";
import { readLocalTerminalOutput, renderTerminalLog, type LocalTerminalOutputSources } from "../agent-output";
import { TerminalMirror } from "../mirror";

function sources(overrides: Partial<LocalTerminalOutputSources> = {}): LocalTerminalOutputSources {
  const live = new Map<string, { at: number; lines: string[] }>([
    ["pty-shell-1", { at: 100, lines: ["$ ls", "a.txt"] }],
    ["pty-shell-2", { at: 300, lines: ["$ pnpm test", "1 failed"] }],
    ["pty-run-dev", { at: 200, lines: ["$ pnpm dev", "ready"] }],
  ]);
  return {
    terminals: () => [...live.keys(), "pty-run-crashed", "pty-shell-exited"].map((sessionId, createdAt) => ({ sessionId, createdAt })),
    outputAt: (id) => live.get(id)?.at ?? null,
    outputLines: async (id, maxLines) => {
      const session = live.get(id);
      return session ? { lines: session.lines.slice(-maxLines), truncated: session.lines.length > maxLines } : null;
    },
    runLog: (id) => id === "pty-run-crashed" ? { log: "$ pnpm dev\r\n\x1b[31mError: EADDRINUSE :3000\x1b[0m\r\n", truncated: false, endedAt: 250 } : null,
    setupLog: () => null,
    ...overrides,
  };
}

describe("Local GetTerminalOutput", () => {
  it("reads the most recently active terminal of the chosen source", async () => {
    expect(await readLocalTerminalOutput(sources(), { maxLines: 10, source: "auto" }))
      .toEqual({ terminalId: "pty-shell-2", lines: ["$ pnpm test", "1 failed"], truncated: false });
    expect(await readLocalTerminalOutput(sources(), { maxLines: 1, source: "terminal" }))
      .toEqual({ terminalId: "pty-shell-2", lines: ["1 failed"], truncated: true });
    // A run that crashed after the newest live run still has its buffered output.
    expect(await readLocalTerminalOutput(sources(), { maxLines: 10, source: "run_script" }))
      .toEqual({ terminalId: "pty-run-crashed", lines: ["$ pnpm dev", "Error: EADDRINUSE :3000"], truncated: false });
  });

  it("reads a terminal by id only within its source and this workspace's terminals", async () => {
    expect((await readLocalTerminalOutput(sources(), { terminalId: "pty-shell-1", maxLines: 10, source: "auto" }))?.lines).toEqual(["$ ls", "a.txt"]);
    expect(await readLocalTerminalOutput(sources(), { terminalId: "pty-shell-1", maxLines: 10, source: "run_script" })).toBeUndefined();
    expect(await readLocalTerminalOutput(sources(), { terminalId: "pty-shell-exited", maxLines: 10, source: "auto" })).toBeUndefined();
    expect(await readLocalTerminalOutput(sources(), { terminalId: "another-workspace", maxLines: 10, source: "auto" })).toBeUndefined();
    expect(await readLocalTerminalOutput(sources({ terminals: () => [] }), { maxLines: 10, source: "auto" })).toBeUndefined();
  });

  it("falls back to a run's buffered output when its PTY exits mid-read", async () => {
    const runLog = vi.fn(() => ({ log: "done\r\n", truncated: true, endedAt: 1 }));
    const result = await readLocalTerminalOutput(sources({ terminals: () => [{ sessionId: "pty-run-x", createdAt: 0 }],
      outputAt: () => 5, outputLines: async () => null, runLog }), { maxLines: 10, source: "auto" });
    expect(result).toEqual({ terminalId: "pty-run-x", lines: ["done"], truncated: true });
  });

  it("can report a silent setup while leaving a legacy output request unchanged", async () => {
    const silent = sources({ setupLog: () => ({ log: "", truncated: false, setup: { state: "starting" } }) });
    const input = { maxLines: 10, source: "setup" as const };
    expect(await readLocalTerminalOutput(silent, input)).toBeUndefined();
    expect(await readLocalTerminalOutput(sources(), { ...input, includeSetupState: true })).toMatchObject({
      lines: [], setup: { state: "not_run" },
    });
    expect(await readLocalTerminalOutput(silent, { ...input, includeSetupState: true })).toEqual({
      terminalId: "setup", lines: [], truncated: false, setup: { state: "starting" },
    });
  });

  it("reads the setup output as text", async () => {
    expect(await readLocalTerminalOutput(sources(), { maxLines: 10, source: "setup" })).toBeUndefined();
    const setup = sources({ setupLog: () => ({ log: "\x1b[1minstall\x1b[0m\r\nprogress 10%\rprogress 100%\r\n", truncated: false }) });
    expect(await readLocalTerminalOutput(setup, { maxLines: 10, source: "setup" }))
      .toEqual({ terminalId: "setup", lines: ["install", "progress 100%"], truncated: false });
  });
});

describe("terminal text lines", () => {
  it("joins wrapped rows and bounds lines and bytes", async () => {
    const mirror = new TerminalMirror(10, 5);
    mirror.write("0123456789abcdef\r\nshort\r\n\r\n");
    expect(await mirror.lines(10, 1024)).toEqual({ lines: ["0123456789abcdef", "short"], truncated: false });
    expect(await mirror.lines(1, 1024)).toEqual({ lines: ["short"], truncated: true });
    expect(await mirror.lines(10, 8)).toEqual({ lines: ["short"], truncated: true });
    mirror.dispose();
    const rendered = await renderTerminalLog(Array.from({ length: 3000 }, (_, i) => `line ${i}`).join("\r\n"), 2000, 256 * 1024);
    expect(rendered.lines).toHaveLength(2000);
    expect(rendered.lines.at(-1)).toBe("line 2999");
    expect(rendered.truncated).toBe(true);
  });
});
