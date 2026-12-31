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

const outputWait = { timeout: 5_000, interval: 10 };

// node-pty can stop draining output 200 ms after exit. Hold successful shells
// at the last read until the test has received their reply.
function shell(host: Host, command: string, program = "/bin/sh", cwd = process.cwd()) {
  const args = ["-c", `printf '%s:' "$PPID"; ${command}`];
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
  const shells = Array.from({ length: 10 }, () => shell(host, 'read line && printf "done-%s" "$line" && read end'));
  const live = new Set(shells);
  try {
    await expect.poll(() => shells.map(item => item.output()), outputWait)
      .toEqual(Array(10).fill(`${pid}:`));
    for (const index of [4, 0, 8, 2, 6, 9, 5, 1, 7, 3]) {
      const item = shells[index]!;
      item.terminal.write(`answer-${index}\r`);
      await expect.poll(item.output, outputWait).toContain(`done-answer-${index}`);
      item.terminal.write("\r");
      const code = await item.exit;
      live.delete(item);
      expect(code).toBe(0);
    }
  } finally {
    // A shell may still need both the answer and the final acknowledgement.
    for (const item of live) item.terminal.write("\r\r");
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
      const mac = process.platform === "darwin";
      const probe = shell(host, mac ? "ulimit -n && read end" : "read end");
      let pid: number;
      try {
        await expect.poll(probe.output, outputWait).toMatch(mac ? /^\d+:(?:\d+|unlimited)\r?\n$/ : /^\d+:$/);
        if (mac) console.log(host, "inherited open-file limit", probe.output().split(":")[1]?.trim());
        pid = Number.parseInt(probe.output(), 10);
        expect(terminalHandles(pid).masters).toBeGreaterThan(0);
        expect(terminalHandles(probe.terminal.pid).slaves).toBeGreaterThan(0);
      } finally {
        probe.terminal.write("\r");
        expect(await probe.exit).toBe(0);
      }

      const before = terminalHandles(pid);
      for (let i = 0; i < 30; i++) {
        const next = shell(host, "printf done && read end");
        try {
          await expect.poll(next.output, outputWait).toBe(`${pid}:done`);
        } finally {
          next.terminal.write("\r");
          expect(await next.exit).toBe(0);
        }
      }
      const after = terminalHandles(pid);
      expect("nonKqueues" in before ? before.nonKqueues : before.total).toBeGreaterThan(0);
      checkHandles(before, after, 30, "30 consecutive shells");

      const missing = "/dev/null/missing";
      for (const [program, cwd] of [[missing, process.cwd()], ["/bin/sh", missing]] as const) {
        const failed = shell(host, "exit 0", program, cwd);
        expect(await failed.exit).not.toBe(0);
      }
      const failedLaunches = terminalHandles(pid);
      checkHandles(after, failedLaunches, 2, "missing program and folder");

      await overlap(host, pid);
      const final = terminalHandles(pid);
      if (mac) console.log(host, { before, after, failedLaunches, final });
      checkHandles(failedLaunches, final, 10, "ten overlapping shells");
    } finally {
      disposePtyHost();
      vi.unstubAllEnvs();
    }
  }, 45_000);
