import { execFileSync } from "node:child_process";
import { closeSync, openSync, readdirSync, readlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { spawnPty } from "../../host/host-pty";
import { disposePtyHost, spawnPtyViaHost } from "../pty-host-client";

function macHandles(files: string[]) {
  const kqueues = files.filter(line => line === "tKQUEUE").length;
  return {
    kqueues,
    nonKqueues: files.filter(line => /^f\d+$/.test(line)).length - kqueues,
    masters: files.filter(line => line === "n/dev/ptmx").length,
    slaves: files.filter(line => /^n\/dev\/ttys\d+$/.test(line)).length,
  };
}

it("counts only kernel queues separately from the other Mac descriptors", () => {
  const files = ["p42", "fcwd", "tDIR", "f3", "tKQUEUE", "f4", "tPIPE",
    "f5", "tCHR", "n/dev/ptmx", "f6", "tCHR", "n/dev/ttys003"];
  expect(macHandles(files)).toEqual({ kqueues: 1, nonKqueues: 3, masters: 1, slaves: 1 });
});

function terminalHandles(pid: number) {
  if (process.platform === "darwin") {
    const files = execFileSync("lsof", ["-nP", "-p", String(pid), "-Fftn"], {
      encoding: "utf8", timeout: 5_000,
    }).split("\n");
    return macHandles(files);
  }

  const folder = `/proc/${pid}/fd`;
  const files = readdirSync(folder).map(fd => {
    try { return readlinkSync(`${folder}/${fd}`); }
    catch (error) {
      // Reading our own directory briefly opens a descriptor in it.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  });
  return {
    total: files.filter(Boolean).length,
    masters: files.filter(file => file === "/dev/pts/ptmx" || file === "/dev/ptmx").length,
    slaves: files.filter(file => /^\/dev\/pts\/\d+$/.test(file ?? "")).length,
  };
}

type Counts = ReturnType<typeof terminalHandles>;

function checkHandles(before: Counts, after: Counts, launches: number, phase: string) {
  if ("kqueues" in before && "kqueues" in after) {
    expect.soft(after.kqueues - before.kqueues, phase).toBeLessThanOrEqual(launches);
    expect.soft(after, phase).toEqual({ ...before, kqueues: after.kqueues });
  } else {
    expect.soft(after, phase).toEqual(before);
  }
}

type Host = "app" | "remote";

const waitForInput = 'read line && printf "done-%s" "$line"';

function shell(host: Host, finish = "printf done", program = "/bin/sh", cwd = process.cwd()) {
  const args = ["-c", `printf '%s:' "$PPID"; ${finish}`];
  const options = { cwd, cols: 80, rows: 24, env: { PATH: "/usr/bin:/bin" } };
  const terminal = host === "app"
    ? spawnPtyViaHost({ shell: program, args, ...options })
    : spawnPty(program, args, options);
  let output = "";
  terminal.onData(data => { output += data; });
  const exit = new Promise<number | null>(resolve => {
    terminal.onExit(event => resolve(typeof event === "object" && event ? event.exitCode : event));
  });
  return { terminal, exit, output: () => output };
}

it("checks the native driver version before keeping the Mac workaround", () => {
  expect(require("node-pty/package.json").version,
    "Check whether the new node-pty closes its own handles and remove mac-pty-handles.cjs if it does.",
  ).toBe("1.1.0");
});

it.runIf(process.platform === "darwin")("measures the Mac scan with 200 open files", () => {
  const scan = require("../mac-pty-handles.cjs");
  const files: number[] = [], times: number[] = [];
  try {
    for (let i = 0; i < 200; i++) files.push(openSync("/dev/null", "r"));
    for (let i = 0; i < 100; i++) {
      const start = performance.now();
      scan(() => ({ fd: -1 }));
      times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    console.log("Mac handle scan (ms)", { median: times[49], p95: times[94] });
  } finally {
    for (const fd of files) closeSync(fd);
  }
});

async function overlap(host: Host, pid: number) {
  const shells = Array.from({ length: 10 }, () => shell(host, waitForInput));
  const live = new Set(shells);
  try {
    await expect.poll(() => shells.map(item => item.output()), { timeout: 5_000 })
      .toEqual(Array(10).fill(`${pid}:`));
    for (const index of [4, 0, 8, 2, 6, 9, 5, 1, 7, 3]) {
      const item = shells[index]!;
      item.terminal.write(`answer-${index}\r`);
      expect(await item.exit).toBe(0);
      live.delete(item);
      expect(item.output()).toContain(`done-answer-${index}`);
    }
  } finally {
    for (const item of live) item.terminal.write("\r");
    await Promise.all(shells.map(item => item.exit));
  }
}

it.runIf(process.platform === "darwin" || process.platform === "linux")
  .each(["app", "remote"] as const)("%s host releases terminal handles across repeated launches", async host => {
    vi.stubEnv("ZEROS_PTY_HOST_SCRIPT", fileURLToPath(new URL("../pty-host.cjs", import.meta.url)));
    vi.stubEnv("ZEROS_PTY_HOST_RUNTIME", process.execPath);
    vi.stubEnv("ZEROS_PTY_NODE_PTY", undefined);
    try {
      // Check both device names against a live pair before trusting a zero count.
      const probe = shell(host, process.platform === "darwin" ? "read line && ulimit -n" : waitForInput);
      let pid: number;
      try {
        await expect.poll(probe.output, { timeout: 5_000 }).toMatch(/^\d+:$/);
        pid = Number.parseInt(probe.output(), 10);
        expect(terminalHandles(pid).masters).toBeGreaterThan(0);
        expect(terminalHandles(probe.terminal.pid).slaves).toBeGreaterThan(0);
      } finally {
        probe.terminal.write("\r");
        expect(await probe.exit).toBe(0);
      }

      if (process.platform === "darwin") {
        const limit = probe.output().split(":")[1]?.trim();
        expect(limit).toMatch(/^(?:\d+|unlimited)$/);
        console.log(host, "inherited open-file limit", limit);
      }

      const before = terminalHandles(pid);
      for (let i = 0; i < 30; i++) {
        const next = shell(host);
        expect(await next.exit).toBe(0);
        expect(next.output()).toBe(`${pid}:done`);
      }
      const after = terminalHandles(pid);
      expect("nonKqueues" in before ? before.nonKqueues : before.total).toBeGreaterThan(0);
      checkHandles(before, after, 30, "30 consecutive shells");

      const missing = "/dev/null/missing";
      for (const [program, cwd] of [[missing, process.cwd()], ["/bin/sh", missing]] as const) {
        const failed = shell(host, undefined, program, cwd);
        expect(await failed.exit).not.toBe(0);
        expect(failed.output()).not.toContain("done");
      }
      const failedLaunches = terminalHandles(pid);
      checkHandles(after, failedLaunches, 2, "missing program and folder");

      await overlap(host, pid);
      const final = terminalHandles(pid);
      if (process.platform === "darwin") console.log(host, { before, after, failedLaunches, final });
      checkHandles(failedLaunches, final, 10, "ten overlapping shells");
    } finally {
      disposePtyHost();
      vi.unstubAllEnvs();
    }
  }, 45_000);
