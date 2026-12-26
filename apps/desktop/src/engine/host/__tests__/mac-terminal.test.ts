import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { HostTerminals } from "../terminals";
import { macWorkspaceCommand, macWorkspaceShell } from "../mac-workspace-shell";

function checkout() {
  const parent = mkdtempSync(join(realpathSync(tmpdir()), "shell-"));
  onTestFinished(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, "a project (1)");
  mkdirSync(root);
  writeFileSync(join(root, ".git"), "gitdir: private");
  writeFileSync(join(parent, "outside"), "sentinel");
  return { root, parent };
}

it.skipIf(process.platform === "darwin")("never substitutes an ordinary shell for macOS isolation", () => {
  expect(() => macWorkspaceShell()).toThrow();
  expect(() => macWorkspaceCommand()).toThrow();
});

const native = process.platform === "darwin" && process.env.ZEROS_TEST_MAC_SHELL === "1";
it.skipIf(!native)("isolates an interactive Mac terminal and preserves job control", async () => {
  const { root, parent } = checkout();
  const pool = new HostTerminals(macWorkspaceShell());
  onTestFinished(() => pool.stop());
  const owner = { controllerId: randomUUID(), workspaceId: randomUUID(), bindingGeneration: 1, grantEpoch: 1 };
  const { terminalId } = await pool.open(owner, root, { cols: 80, rows: 24 }, () => true);
  const write = (data: string) => pool.control(owner, { operation: "PTY_WRITE", params: { terminalId, data } });
  const read = () => pool.list(owner, { terminalId }).output;
  await expect.poll(read, { timeout: 5000 }).toMatch(/^This terminal is limited to this workspace, without Git and the network\.\r\n/);
  write("echo $((19*17)) > answer; cat answer\r");
  await expect.poll(read, { timeout: 5000 }).toContain("323");
  expect(readFileSync(join(root, "answer"), "utf8")).toBe("323\n");
  pool.control(owner, { operation: "PTY_RESIZE", params: { terminalId, cols: 117, rows: 42 } });
  write("stty size\r");
  await expect.poll(read).toContain("42 117");
  write("echo overwrite > ../outside; sleep 20\r");
  await expect.poll(read).toContain("sleep 20");
  write("\x03");
  write("echo $((151*17))\r");
  await expect.poll(read, { timeout: 3000 }).toContain("2567");
  await pool.stop();
  expect(readFileSync(join(parent, "outside"), "utf8")).toBe("sentinel");
}, 20_000);

it.skipIf(!native)("limits a Mac agent command to the checkout and stops it when access ends", async () => {
  const { root, parent } = checkout();
  symlinkSync(join(parent, "outside"), join(root, "alias"));
  const run = macWorkspaceCommand();
  const signal = new AbortController().signal;
  const ok = () => true;
  const result = await run(root, 'test -z "$SSH_AUTH_SOCK" && echo allowed > proof && cat proof', signal, ok);
  expect(result).toEqual({ output: "allowed\n", exitCode: 0 });
  for (const script of ["cat ../outside", "cat alias", "cat .git", "echo x > alias", "echo x > .git", "rm .git"]) {
    const denied = await run(root, script, signal, ok);
    expect(denied.exitCode, script).not.toBe(0);
    expect(denied.output).not.toContain("sentinel");
  }
  expect(readFileSync(join(parent, "outside"), "utf8")).toBe("sentinel");
  expect(readFileSync(join(root, ".git"), "utf8")).toBe("gitdir: private");
  let active = true;
  const pending = run(root, "echo start > proof; sleep 25; echo late > proof", signal, () => active);
  await expect.poll(() => readFileSync(join(root, "proof"), "utf8")).toBe("start\n");
  active = false;
  await expect(pending).rejects.toThrow();
  linkSync(join(parent, "outside"), join(root, "hard"));
  await expect(run(root, "cat hard", signal, ok)).rejects.toThrow();
}, 15_000);

it.skipIf(!native)("blocks network access to a reachable loopback listener", async () => {
  const { root } = checkout();
  const listener = createServer(socket => socket.destroy());
  onTestFinished(() => { listener.close(); });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Missing listener");
  const args = ["-z", "-G", "1", "127.0.0.1", String(address.port)];
  await promisify(execFile)("/usr/bin/nc", args, { timeout: 3000 });
  const result = await macWorkspaceCommand()(root, "/usr/bin/nc " + args.join(" "), new AbortController().signal, () => true);
  expect(result.exitCode).not.toBe(0);
  await promisify(execFile)("/usr/bin/nc", args, { timeout: 3000 });
}, 15_000);
