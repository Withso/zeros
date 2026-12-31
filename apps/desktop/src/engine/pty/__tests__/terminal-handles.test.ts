import { execFileSync } from "node:child_process";
import { readdirSync, readlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { spawnPty } from "../../host/host-pty";
import { disposePtyHost, spawnPtyViaHost } from "../pty-host-client";

function terminalHandles(pid: number) {
  if (process.platform === "darwin") {
    const files = execFileSync("lsof", ["-nP", "-p", String(pid), "-Fn"], {
      encoding: "utf8", timeout: 5_000,
    }).split("\n");
    return {
      masters: files.filter(line => line === "n/dev/ptmx").length,
      slaves: files.filter(line => /^n\/dev\/ttys\d+$/.test(line)).length,
    };
  }

  const folder = `/proc/${pid}/fd`;
  const files = readdirSync(folder).map(fd => {
    try { return readlinkSync(`${folder}/${fd}`); }
    catch (error) {
      // Reading our own directory briefly opens a descriptor in it.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  });
  return {
    masters: files.filter(file => file === "/dev/pts/ptmx" || file === "/dev/ptmx").length,
    slaves: files.filter(file => /^\/dev\/pts\/\d+$/.test(file)).length,
  };
}

function shell(host: "app" | "remote", waitForInput = false) {
  const args = ["-c", `printf '%s:' "$PPID"; ${waitForInput ? "read line;" : ""} printf done`];
  const options = { cwd: process.cwd(), cols: 80, rows: 24, env: { PATH: "/usr/bin:/bin" } };
  const terminal = host === "app"
    ? spawnPtyViaHost({ shell: "/bin/sh", args, ...options })
    : spawnPty("/bin/sh", args, options);
  let output = "";
  terminal.onData(data => { output += data; });
  const exit = new Promise<number | null>(resolve => {
    terminal.onExit(event => resolve(typeof event === "object" && event ? event.exitCode : event));
  });
  return { terminal, exit, output: () => output };
}

it.runIf(process.platform === "darwin" || process.platform === "linux")
  .each(["app", "remote"] as const)("%s host returns all handles after 30 terminals", async host => {
    vi.stubEnv("ZEROS_PTY_HOST_SCRIPT", fileURLToPath(new URL("../pty-host.cjs", import.meta.url)));
    vi.stubEnv("ZEROS_PTY_HOST_RUNTIME", process.execPath);
    vi.stubEnv("ZEROS_PTY_NODE_PTY", undefined);
    try {
      // Check both device names against a live pair before trusting a zero count.
      const probe = shell(host, true);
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

      const before = terminalHandles(pid);
      for (let i = 0; i < 30; i++) {
        const next = shell(host);
        expect(await next.exit).toBe(0);
        expect(next.output()).toBe(`${pid}:done`);
      }
      expect(terminalHandles(pid)).toEqual(before);
    } finally {
      disposePtyHost();
      vi.unstubAllEnvs();
    }
  }, 45_000);
