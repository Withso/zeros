// Uses a real Node PTY host and shell; this does not test Bun's in-process node-pty behavior.

import { describe, it, expect, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import * as fs from "node:fs";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Terminal } from "@xterm/headless";
import { registerTerminalKeyboard } from "@zeros/protocol/terminal-keyboard";
import {
  spawnPtyViaHost,
  disposePtyHost,
  ptyHostRespawnHoldOffMsForTests,
  currentPtyHostBirth,
} from "../pty-host-client";
import type { PtyHandle } from "../service";
import type { PtyExitReason } from "@zeros/protocol/messages";
import { HostExecutionBoundary } from "../../agents/containment/host-boundary";
import { createNodePtyShell } from "../node-pty-spawn";
import { buildPtyEnv } from "../shell-setup";

vi.mock("node:fs", async original => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, openSync: vi.fn(actual.openSync) };
});

const SHELL =
  process.env.SHELL && process.env.SHELL.length > 0
    ? process.env.SHELL
    : "/bin/sh";

const FISH_SHELL = (process.env.PATH ?? "").split(path.delimiter)
  .map((dir) => path.join(dir, "fish"))
  .find((shell) => path.isAbsolute(shell) && existsSync(shell));

/** Use the checkout's host script even if ZEROS_PTY_HOST_SCRIPT points at a packaged copy. */
const SOURCE_HOST_SCRIPT = fileURLToPath(
  new URL("../pty-host.cjs", import.meta.url),
);

/** The reap test needs job control and disown; disable Bash history expansion on a separate input line before reading $!. */
const JOB_CONTROL_SHELL = [
  { shell: "/bin/zsh", args: ["-f", "-i"], prelude: "" },
  {
    shell: "/bin/bash",
    args: ["--norc", "--noprofile", "-i"],
    prelude: "set +H",
  },
].find((candidate) => existsSync(candidate.shell));

/** A runner's ps may reject these fields; diagnostics must not mask the assertion. */
function describeProcess(pid: number | null): string {
  if (!pid) return "no pid";
  try {
    return execFileSync(
      "ps",
      ["-o", "pid=,ppid=,pgid=,stat=,command=", "-p", String(pid)],
      { encoding: "utf8" },
    ).trim();
  } catch {
    return "process details unavailable";
  }
}

function makeHandle(): {
  handle: PtyHandle;
  data: () => string;
  exit: Promise<{
    code: number | null;
    signal: number | null;
    reason?: PtyExitReason;
  }>;
} {
  let buf = "";
  let resolveExit: (v: {
    code: number | null;
    signal: number | null;
    reason?: PtyExitReason;
  }) => void;
  const exit = new Promise<{
    code: number | null;
    signal: number | null;
    reason?: PtyExitReason;
  }>((r) => {
    resolveExit = r;
  });
  const handle = spawnPtyViaHost({
    shell: SHELL,
    args: [],
    cwd: process.cwd(),
    cols: 80,
    rows: 24,
    env: process.env as Record<string, string>,
  });
  handle.onData((d) => {
    buf += d;
  });
  handle.onExit((code, signal, reason) =>
    resolveExit({ code, signal, reason }),
  );
  return { handle, data: () => buf, exit };
}

async function waitFor(
  data: () => string,
  pred: (s: string) => boolean,
  timeoutMs = 4000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred(data())) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return pred(data());
}

afterEach(() => {
  // Dispose the shared host so output cannot reach the next test.
  disposePtyHost();
  vi.mocked(fs.openSync).mockReset();
  vi.restoreAllMocks();
});

describe.runIf(process.platform === "linux")("original shared PTY host birth", () => {
  it("captures the original child at spawn and retains it after its last session exits", async () => {
    expect(currentPtyHostBirth()).toBeNull();
    const opened = vi.mocked(fs.openSync);
    const { handle, data, exit } = makeHandle();
    const birth = currentPtyHostBirth();
    expect(birth).not.toBeNull();
    expect(Object.keys(birth!).sort()).toEqual(["parent", "pid", "startToken"]);
    expect(Object.isFrozen(birth)).toBe(true);
    expect(birth!.parent).toBe(process.pid);
    const call = opened.mock.calls.find(([file]) => file === `/proc/${birth!.pid}/stat`);
    expect(call).toBeDefined();
    expect(Number(call![1]) & fs.constants.O_NOFOLLOW).toBe(fs.constants.O_NOFOLLOW);
    const stat = fs.readFileSync(`/proc/${birth!.pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
    expect(stat.startsWith(`${birth!.pid} (`)).toBe(true);
    expect(Number(fields[1])).toBe(birth!.parent);
    expect(fields[19]).toBe(birth!.startToken);
    expect(await waitFor(data, () => handle.pid > 0)).toBe(true);
    expect(handle.pid).not.toBe(birth!.pid);
    handle.write("exit 0\r");
    await exit;
    expect(currentPtyHostBirth()).toBe(birth);
  });

  it("clears on disposal and never lets an old child's close clear its successor", async () => {
    const first = makeHandle(), original = currentPtyHostBirth();
    expect(original).not.toBeNull();
    expect(await waitFor(first.data, () => first.handle.pid > 0)).toBe(true);
    disposePtyHost();
    expect(currentPtyHostBirth()).toBeNull();
    const second = makeHandle(), successor = currentPtyHostBirth();
    expect(successor).not.toBeNull();
    expect(successor!.pid).not.toBe(original!.pid);
    expect(await waitFor(second.data, () => second.handle.pid > 0)).toBe(true);
    expect(await waitFor(() => "", () => !fs.existsSync(`/proc/${original!.pid}/stat`))).toBe(true);
    expect(currentPtyHostBirth()).toBe(successor);
  });

  it("clears a lost host and captures a new original birth on respawn", async () => {
    const first = makeHandle(), original = currentPtyHostBirth();
    expect(original).not.toBeNull();
    expect(await waitFor(first.data, () => first.handle.pid > 0)).toBe(true);
    process.kill(original!.pid, "SIGTERM");
    expect((await first.exit).reason).toBe("host-lost");
    expect(currentPtyHostBirth()).toBeNull();
    const second = makeHandle(), successor = currentPtyHostBirth();
    expect(successor).not.toBeNull();
    expect(successor!.pid).not.toBe(original!.pid);
    expect(await waitFor(second.data, () => second.handle.pid > 0)).toBe(true);
  });

  it("keeps ordinary PTY operation available when the original birth read fails", async () => {
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(fs.openSync).mockImplementation((...args) => {
      if (/^\/proc\/\d+\/stat$/.test(String(args[0]))) throw Object.assign(new Error("unavailable"), { code: "EACCES" });
      return actual.openSync(...args);
    });
    const { handle, data } = makeHandle();
    expect(currentPtyHostBirth()).toBeNull();
    expect(await waitFor(data, () => handle.pid > 0)).toBe(true);
    handle.write("echo ZEROS_BIRTH_READ_FAILURE_OK\r");
    expect(await waitFor(data, bytes => bytes.includes("ZEROS_BIRTH_READ_FAILURE_OK"))).toBe(true);
    expect(currentPtyHostBirth()).toBeNull();
  });

  it.each(["symlink", "overflow", "directory", "truncated", "wrong-pid", "wrong-parent"])(
    "grants no exemption for %s birth evidence and keeps the terminal usable", async condition => {
      const directory = await mkdtemp(path.join(tmpdir(), "zeros-pty-birth-"));
      const artifact = path.join(directory, "stat"), actual = await vi.importActual<typeof import("node:fs")>("node:fs");
      try {
        await writeFile(artifact, condition === "overflow" ? "0".repeat(4097) : "truncated");
        if (condition === "symlink") await symlink(artifact, path.join(directory, "stat-link"));
        // Inject only the proc-stat read; the real child still uses normal argv, environment, and IPC.
        vi.mocked(fs.openSync).mockImplementation((...args) => {
          const match = /^\/proc\/([1-9][0-9]*)\/stat$/.exec(String(args[0]));
          if (!match) return actual.openSync(...args);
          if (condition === "wrong-pid" || condition === "wrong-parent") {
            const source = actual.readFileSync(args[0], "utf8"), end = source.lastIndexOf(")");
            const fields = source.slice(end + 1).trim().split(/\s+/);
            if (condition === "wrong-parent") fields[1] = String(process.pid + 1);
            actual.writeFileSync(artifact, (condition === "wrong-pid" ? source.slice(0, end + 1).replace(/^\d+/, "1") : source.slice(0, end + 1)) + " " + fields.join(" "));
          }
          const file = condition === "directory" ? directory : condition === "symlink" ? path.join(directory, "stat-link") : artifact;
          return actual.openSync(file, args[1], args[2]);
        });
        const { handle, data } = makeHandle();
        expect(currentPtyHostBirth()).toBeNull();
        expect(await waitFor(data, () => handle.pid > 0)).toBe(true);
        expect(currentPtyHostBirth()).toBeNull();
      } finally {
        disposePtyHost();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("does not capture a birth on a non-Linux host", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    let terminal!: ReturnType<typeof makeHandle>;
    try {
      Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
      terminal = makeHandle();
      expect(currentPtyHostBirth()).toBeNull();
      expect(vi.mocked(fs.openSync).mock.calls.some(([file]) => /^\/proc\/\d+\/stat$/.test(String(file)))).toBe(false);
    } finally { Object.defineProperty(process, "platform", platform); }
    expect(await waitFor(terminal.data, () => terminal.handle.pid > 0)).toBe(true);
    expect(currentPtyHostBirth()).toBeNull();
  });
});

describe("pty-host-client — out-of-process node-pty", () => {
  it.each(["/bin/bash", "/bin/zsh", ...(FISH_SHELL ? [FISH_SHELL] : [])].filter(existsSync))(
    "sends plain Shift+Enter at the return to %s after a foreground program is killed",
    async (shell) => {
      const home = await mkdtemp(path.join(tmpdir(), "zeros-pty-prompt-"));
      vi.stubEnv("SHELL", shell);
      vi.stubEnv("ZEROS_DATA_DIR", home);
      try {
        const env = buildPtyEnv({ scrub: true, cwd: home });
        env.HOME = home;
        if (shell.endsWith("bash")) env.PROMPT_COMMAND = "printf user-hook";
        const handle = createNodePtyShell({ cwd: home, cols: 80, rows: 24, env });
        const term = new Terminal({ allowProposedApi: true, cols: 80, rows: 24 });
        let output = "";
        let sawPrompt = false;
        let negotiated = false;
        let shiftEnterAtPrompt: string | undefined;
        // xterm runs newer handlers first. Observe our mark after the keyboard reset
        // and before fish can enable its own keyboard mode.
        term.parser.registerOscHandler(133, (data) => {
          if (data === "A") {
            sawPrompt = true;
            if (negotiated) shiftEnterAtPrompt ??= keyboard.shiftEnterSequence() ?? "\r";
          }
          return false;
        });
        const keyboard = registerTerminalKeyboard(term, (data) => handle.write(data));
        term.parser.registerCsiHandler({ prefix: ">", final: "u" }, ([flags]) => {
          if (flags === 1) negotiated = true;
          return false;
        });
        term.onData((data) => handle.write(data));
        handle.onData((data) => {
          output += data;
          term.write(data);
        });
        try {
          await vi.waitFor(() => expect(sawPrompt).toBe(true), { timeout: 4000 });
          if (shell.endsWith("bash")) expect(output).toContain("user-hook");
          handle.write("sh -c 'printf \"\\033[>1u\"; kill -KILL \"$$\"'\r");
          const shiftEnter = await vi.waitFor(() => {
            if (shiftEnterAtPrompt === undefined) throw new Error("Shell prompt mark missing after negotiation");
            return shiftEnterAtPrompt;
          }, { timeout: 4000 });
          const writeInput = vi.fn();
          term.onData(writeInput);
          term.input(shiftEnter, true);
          expect(writeInput).toHaveBeenCalledExactlyOnceWith("\r");
        } finally {
          handle.kill();
          keyboard.dispose();
          term.dispose();
        }
      } finally {
        vi.unstubAllEnvs();
        await rm(home, { recursive: true, force: true });
      }
    }, 10_000,
  );

  it.skipIf(process.platform === "win32").each(["/bin/bash", "/bin/zsh"].filter(existsSync))(
    "puts Zeros' Git folder in front once in %s, after the person's own files",
    async (shell) => {
      const home = await mkdtemp(path.join(tmpdir(), "zeros-pty-git-"));
      vi.stubEnv("SHELL", shell);
      vi.stubEnv("ZEROS_DATA_DIR", home);
      try {
        for (const name of [".bash_profile", ".zshrc", ".zlogin"]) await writeFile(path.join(home, name), 'PATH="/theirs:$PATH"\n');
        const base = { ...buildPtyEnv({ scrub: true, cwd: home }), HOME: home, PATH: "/ours:/usr/bin:/bin" };
        const look = async (env: Record<string, string>, ...lines: string[]) => {
          const handle = createNodePtyShell({ cwd: home, cols: 200, rows: 24, env });
          let output = "";
          handle.onData((data) => { output += data; });
          try {
            const found: string[] = [];
            for (const [index, line] of lines.entries()) {
              handle.write(`${line}; echo "at${"$"}((${index}+0))=$PATH="\r`);
              found.push(await vi.waitFor(() => {
                const seen = new RegExp(`at${index}=([^=]*)=`).exec(output)?.[1];
                if (seen === undefined) throw new Error(output);
                return seen;
              }, { timeout: 8000 }));
            }
            return found;
          } finally { handle.kill(); }
        };
        const ours = { ...base, ZEROS_GIT_AUTH_HELPER: "/ours/git-credential-zeros" };
        const [first, changed, later] = await look(ours, ":", 'PATH="/changed:$PATH"', ":");
        expect(first).toMatch(/^\/ours:(?:.*:)?\/theirs:/);
        expect(first!.split(":").filter(folder => folder === "/ours")).toHaveLength(1);
        // What the person changes afterwards stays.
        expect([changed, later]).toEqual([`/changed:${first}`, `/changed:${first}`]);
        // Without the folder, and with a folder that isn't on the PATH, nothing changes.
        expect((await look(base, ":"))[0]).toMatch(/^\/theirs:/);
        expect((await look({ ...ours, PATH: "/usr/bin:/bin" }, ":"))[0]).not.toContain("/ours");
      } finally {
        vi.unstubAllEnvs();
        await rm(home, { recursive: true, force: true });
      }
    }, 40_000,
  );

  it("streams shell output and round-trips keystrokes", async () => {
    const { handle, data } = makeHandle();
    // The PTY may echo the command marker as well as print it.
    await new Promise((r) => setTimeout(r, 400));
    handle.write("echo ZEROS_PTY_OK_123\r");
    const ok = await waitFor(data, (s) => s.includes("ZEROS_PTY_OK_123"));
    expect(ok).toBe(true);
    expect(handle.pid).toBeGreaterThan(0);
  });

  it("propagates a clean shell exit to onExit", async () => {
    const { handle, exit } = makeHandle();
    await new Promise((r) => setTimeout(r, 400));
    handle.write("exit 0\r");
    const result = await Promise.race([
      exit,
      new Promise<null>((r) => setTimeout(() => r(null), 4000)),
    ]);
    expect(result).not.toBeNull();
  });

  it.runIf(process.platform !== "win32")(
    "rebinds a host supervisor to the trusted PTY launcher",
    async () => {
      const dataRoot = await mkdtemp(
        path.join(tmpdir(), "zeros-pty-supervisor-parent-"),
      );
      const priorDataRoot = process.env.ZEROS_DATA_DIR;
      process.env.ZEROS_DATA_DIR = dataRoot;
      let prepared: Awaited<
        ReturnType<HostExecutionBoundary["prepare"]>
      > | null = null;
      try {
        prepared = await new HostExecutionBoundary().prepare({
          executionId: "pty-supervisor-parent",
          actor: "repo-code-task",
          cwd: process.cwd(),
          workspaceRoot: process.cwd(),
        });
        const launch = prepared.wrapSpawn({
          command: "/bin/sh",
          args: ["-c", "printf 'ZEROS_SUPERVISED_PTY_OK\\n'"],
          cwd: process.cwd(),
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
          stdio: "inherit",
        });
        let output = "";
        let resolveExit!: (value: {
          code: number | null;
          reason?: PtyExitReason;
        }) => void;
        const exit = new Promise<{
          code: number | null;
          reason?: PtyExitReason;
        }>((resolve) => {
          resolveExit = resolve;
        });
        const handle = spawnPtyViaHost({
          shell: launch.command,
          args: [...launch.args],
          cwd: launch.cwd,
          cols: 80,
          rows: 24,
          env: { ...launch.env },
          immediateParentPidArgIndex: launch.immediateParentPidArgIndex,
        });
        handle.onSpawned((pid) => prepared!.trackProcessGroup(pid));
        handle.onData((chunk) => {
          output += chunk;
        });
        handle.onExit((code, _signal, reason) => resolveExit({ code, reason }));

        const result = await Promise.race([
          exit,
          new Promise<never>((_resolve, reject) =>
            setTimeout(
              () => reject(new Error("supervised PTY did not exit")),
              4_000,
            ),
          ),
        ]);
        expect(result).toEqual({ code: 0, reason: undefined });
        expect(output).toContain("ZEROS_SUPERVISED_PTY_OK");
      } finally {
        disposePtyHost();
        await prepared?.stopAndProve().catch(() => undefined);
        if (priorDataRoot === undefined) delete process.env.ZEROS_DATA_DIR;
        else process.env.ZEROS_DATA_DIR = priorDataRoot;
        await rm(dataRoot, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform !== "win32" && JOB_CONTROL_SHELL !== undefined)(
    "reaps a background job when its live terminal is killed",
    async () => {
      const priorHostScript = process.env.ZEROS_PTY_HOST_SCRIPT;
      process.env.ZEROS_PTY_HOST_SCRIPT = SOURCE_HOST_SCRIPT;
      let output = "";
      let childPid: number | null = null;
      const handle = spawnPtyViaHost({
        shell: JOB_CONTROL_SHELL!.shell,
        args: JOB_CONTROL_SHELL!.args,
        cwd: process.cwd(),
        cols: 80,
        rows: 24,
        env: process.env as Record<string, string>,
      });
      const exit = new Promise<void>((resolve) =>
        handle.onExit(() => resolve()),
      );
      handle.onData((chunk) => {
        output += chunk;
        const match = /ZEROS_BG_PID:(\d+)/.exec(output);
        if (match) childPid = Number(match[1]);
      });
      try {
        const ready = await waitFor(
          () => output,
          () => handle.pid > 0,
          4_000,
        );
        expect(ready).toBe(true);
        if (JOB_CONTROL_SHELL!.prelude) {
          handle.write(`${JOB_CONTROL_SHELL!.prelude}\r`);
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        // Job control gives the descendant a separate process group; nohup and disown keep shell teardown from masking a missed reap.
        handle.write(
          "set -m; nohup sleep 30 </dev/null >/dev/null 2>&1 & child=$!; disown; echo ZEROS_BG_PID:$child\r",
        );
        const childStarted = await waitFor(
          () => output,
          () => childPid !== null,
          4_000,
        );
        expect(childStarted).toBe(true);
        const beforeKill = describeProcess(childPid);
        handle.kill();
        await Promise.race([
          exit,
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error("terminal shell did not exit")),
              4_000,
            ),
          ),
        ]);
        expect(childPid).toBeGreaterThan(0);
        const gone = await waitFor(
          () => "",
          () => {
            try {
              const state = execFileSync(
                "ps",
                ["-o", "stat=", "-p", String(childPid)],
                { encoding: "utf8" },
              ).trim();
              return state.length === 0 || state.startsWith("Z");
            } catch {
              return true;
            }
          },
          2_000,
        );
        const processRow = gone ? "" : describeProcess(childPid);
        expect(
          gone,
          `shell=${JOB_CONTROL_SHELL!.shell}; before=${beforeKill}; after=${processRow}`,
        ).toBe(true);
      } finally {
        if (priorHostScript === undefined)
          delete process.env.ZEROS_PTY_HOST_SCRIPT;
        else process.env.ZEROS_PTY_HOST_SCRIPT = priorHostScript;
        if (childPid) {
          try {
            process.kill(childPid, "SIGKILL");
          } catch {
            /* already reaped */
          }
        }
      }
    },
  );

  it("survives resize and kill without throwing", async () => {
    const { handle, data, exit } = makeHandle();
    const ready = await waitFor(data, () => handle.pid > 0, 4000);
    expect(ready).toBe(true);
    expect(handle.pid).toBeGreaterThan(0);
    expect(() => handle.resize(120, 40)).not.toThrow();
    expect(() => handle.kill()).not.toThrow();
    const result = await Promise.race([
      exit,
      new Promise<null>((r) => setTimeout(() => r(null), 4000)),
    ]);
    expect(result).not.toBeNull();
  });

  it("synthesizes an exit when the host is disposed under a live session", async () => {
    const { handle, data, exit } = makeHandle();
    // Wait for the spawn acknowledgment so disposal exercises a live session.
    await waitFor(data, () => handle.pid > 0, 4000);
    expect(handle.pid).toBeGreaterThan(0);
    disposePtyHost();
    const result = await Promise.race([
      exit,
      new Promise<null>((r) => setTimeout(() => r(null), 4000)),
    ]);
    expect(result).not.toBeNull();
    expect(result?.reason).toBe("host-lost");
  });

  it("reports an unloadable node-pty host as unavailable", async () => {
    disposePtyHost();
    const previous = process.env.ZEROS_PTY_NODE_PTY;
    process.env.ZEROS_PTY_NODE_PTY = "/definitely/missing/node-pty.js";
    try {
      const { exit } = makeHandle();
      const result = await Promise.race([
        exit,
        new Promise<null>((r) => setTimeout(() => r(null), 4000)),
      ]);
      expect(result).not.toBeNull();
      expect(result?.reason).toBe("host-unavailable");
    } finally {
      if (previous === undefined) delete process.env.ZEROS_PTY_NODE_PTY;
      else process.env.ZEROS_PTY_NODE_PTY = previous;
    }
  });

  it("holds off respawning after a fatal node-pty load failure (no doomed child per open)", async () => {
    disposePtyHost();
    const previous = process.env.ZEROS_PTY_NODE_PTY;
    process.env.ZEROS_PTY_NODE_PTY = "/definitely/missing/node-pty.js";
    try {
      const first = makeHandle();
      const r1 = await Promise.race([
        first.exit,
        new Promise<null>((r) => setTimeout(() => r(null), 8000)),
      ]);
      expect(r1?.reason).toBe("host-unavailable");
      // The fatal load failure must engage hold-off before notifying session listeners.
      expect(ptyHostRespawnHoldOffMsForTests()).toBeGreaterThan(0);

      const second = makeHandle();
      const r2 = await Promise.race([
        second.exit,
        new Promise<null>((r) => setTimeout(() => r(null), 4000)),
      ]);
      expect(r2?.reason).toBe("host-unavailable");
      expect(ptyHostRespawnHoldOffMsForTests()).toBeGreaterThan(0);

      disposePtyHost();
      expect(ptyHostRespawnHoldOffMsForTests()).toBe(0);
    } finally {
      if (previous === undefined) delete process.env.ZEROS_PTY_NODE_PTY;
      else process.env.ZEROS_PTY_NODE_PTY = previous;
    }
  });
});
