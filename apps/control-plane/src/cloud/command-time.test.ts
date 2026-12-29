import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { commandPressure, timedCommand, waitedMs } from "./command-time.js";

describe("a command that measures itself on the machine", () => {
  const directory = mkdtempSync(join(tmpdir(), "zeros-command-time-")), uptime = join(directory, "uptime");
  beforeEach(() => rmSync(uptime, { force: true }));
  afterAll(() => rmSync(directory, { recursive: true, force: true }));
  const shells = ["sh", "bash", "dash"].filter(shell => spawnSync(shell, ["-c", ":"]).status === 0);
  /** Its uptime is a file here, so the command itself can move it. */
  const run = (shell: string, command: string) => {
    const result = spawnSync(shell, ["-c", timedCommand(command).replaceAll("/proc/uptime", uptime)], { encoding: "utf8" });
    return { code: result.status, out: result.stdout, err: result.stderr };
  };
  const takes = (from: string, to: string, rest = "") => { writeFileSync(uptime, `${from} 9.99\n`); return `bash -c 'echo "it'\\''s done"; echo ${to} 9.99 > ${uptime}'${rest}`; };

  it.each(shells)("prints how long it ran after its own output, in %s", shell => {
    expect(run(shell, takes("12.34", "13.35"))).toEqual({ code: 0, out: "it's done\nzeros-ran-1010\n", err: "" });
    // A leading zero is no octal number, and a carry is no loss.
    expect(run(shell, takes("8.09", "10.08"))).toEqual({ code: 0, out: "it's done\nzeros-ran-1990\n", err: "" });
    expect(run(shell, takes("0.50", "0.50"))).toEqual({ code: 0, out: "it's done\nzeros-ran-0\n", err: "" });
  });
  it.each(shells)("keeps the command's exit code, in %s", shell => {
    expect(run(shell, `${takes("1.00", "2.50")}\nbash -c 'exit 7'`)).toEqual({ code: 7, out: "it's done\nzeros-ran-1500\n", err: "" });
  });
  it.each(shells)("prints nothing of its own on a machine that cannot tell, in %s", shell => {
    expect(run(shell, "echo kept; bash -c 'exit 3'")).toEqual({ code: 3, out: "kept\n", err: "" });
    for (const [from, to] of [["", "2.50"], ["1.00", ""], ["1.00", "soon"], ["1", "2"], ["1.00", "$(id)"], ["1.00", "x.yz"], ["1.00", "3.2.10"], ["1.2.10", "3.10"]]) {
      writeFileSync(uptime, `${from}\n`);
      expect(run(shell, `printf '%s\\n' '${to}' > ${uptime}; bash -c 'exit 3'`)).toEqual({ code: 3, out: "", err: "" });
    }
  });
  it.each(shells)("samples only the fast wake and keeps partial totals and exit status in %s", shell => {
    const file = join(directory, "io");
    writeFileSync(file, "some avg10=0 avg60=0 avg300=0 total=32\nfull avg10=0 avg60=0 avg300=0 total=7\n");
    const command = `echo zeros-wake-install; echo 'some a b c total=38' >${file}; bash -c 'exit 3'`;
    const result = spawnSync(shell, ["-c", timedCommand(command, true).replaceAll("/proc/pressure", directory)], { encoding: "utf8" });
    expect(result.status).toBe(3);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("zeros-wake-install\n");
    expect(commandPressure(result.stdout)).toEqual({ before: { ioSomeUs: 32, ioFullUs: 7 }, after: { ioSomeUs: 38 } });
    expect(commandPressure(run(shell, "echo plain").out)).toEqual({});
  });

  it("rejects non-numeric, unsafe and unknown fields even in a machine's answer", () => {
    expect(commandPressure("zeros-psi-before-cpu-some-0\r\nzeros-psi-after-cpu-full-42\nzeros-psi-after-io-full-9007199254740992\n" +
      "zeros-psi-before-io-full-private\nzeros-psi-after-io-some-7 with text\nzeros-psi-after-other-full-22")).toEqual({
      before: { cpuSomeUs: 0 }, after: { cpuFullUs: 42 },
    });
  });

  it.skipIf(process.platform !== "linux")("measures a real command", () => {
    const out = execFileSync("sh", ["-c", timedCommand("bash -c 'sleep 0.3; echo zeros-wake-started-pin'")], { encoding: "utf8" });
    expect(out).toMatch(/^zeros-wake-started-pin\nzeros-ran-(\d+)\n$/);
    const ran = Number(/zeros-ran-(\d+)/.exec(out)![1]);
    expect(ran).toBeGreaterThanOrEqual(290); expect(ran).toBeLessThan(3_000);
  });
});

describe("what was waiting in a call", () => {
  it("is the call without the command's own time", () => {
    expect(waitedMs("runtime-changed\nzeros-ran-1000\n", 4_000)).toBe(3_000);
    expect(waitedMs("zeros-ran-1000\r\n", 4_000.4)).toBe(3_000);
    expect(waitedMs("zeros-ran-0\n", 4_000)).toBe(4_000);
    expect(waitedMs("zeros-ran-4000\n", 4_000)).toBe(0);
  });
  it.each([["no number", "runtime-changed\n"], ["a negative one", "zeros-ran--20\n"], ["one longer than the call", "zeros-ran-4001\n"],
    ["one that is none", "zeros-ran-soon\n"], ["one inside a line", "echo zeros-ran-1000\n"], ["one beyond all sense", `zeros-ran-${"9".repeat(20)}\n`]])("is unknown with %s", (_name, stdout) => {
    expect(waitedMs(stdout, 4_000)).toBeUndefined();
  });
});
