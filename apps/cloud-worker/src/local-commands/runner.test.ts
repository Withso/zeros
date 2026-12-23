import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { LocalCommandMacResultSchema } from "@zeros/protocol/local-commands";
import { runCommand } from "./runner";

let directory: string;
beforeEach(async () => { directory = await realpath(await mkdtemp(join(tmpdir(), "workspace-command-"))); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });
const run = async (command: string, options: { cwd?: string; timeoutMs?: number; signal?: AbortSignal; streamBytes?: number; env?: Record<string, string>; redact?: (text: string) => string } = {}) =>
  LocalCommandMacResultSchema.parse(await runCommand({ command, cwd: options.cwd ?? directory, timeoutMs: options.timeoutMs ?? 20_000 },
    { env: { PATH: process.env.PATH, HOME: directory, ...options.env }, signal: options.signal ?? new AbortController().signal, redact: options.redact ?? (text => text), streamBytes: options.streamBytes }));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const written = async (name: string) => (await readFile(join(directory, name), "utf8").catch(() => "")).trim();

it("runs in the folder with the given environment and returns both streams and the exit code", async () => {
  expect(await run("pwd; echo $PWD $ONLY_HERE; echo bad >&2; exit 3", { env: { ONLY_HERE: "yes" } })).toEqual({ outcome: "completed", code: 3, cwd: directory,
    stdout: `${directory}\n${directory} yes\n`, stderr: "bad\n", stdoutTruncated: false, stderrTruncated: false });
});

it("runs nothing when the folder is missing or a file", async () => {
  await writeFile(join(directory, "file"), "");
  for (const name of ["none", "file"]) expect(await run("touch ran", { cwd: join(directory, name) })).toEqual({ outcome: "failed", error: "cwd_not_found" });
  expect(await run("touch ran", { signal: AbortSignal.abort() })).toEqual({ outcome: "cancelled" });
  expect(await written("ran")).toBe("");
  await expect(readFile(join(directory, "ran"))).rejects.toThrow();
});

it("ends the whole process group at the time limit, on Stop and when the shell leaves", async () => {
  const child = "sleep 300 & echo $! > pid; ";
  expect(await run(`${child}wait`, { timeoutMs: 1_500 })).toMatchObject({ outcome: "command_timed_out", timedOut: true, code: null });
  await expect.poll(async () => alive(Number(await written("pid")))).toBe(false);
  await rm(join(directory, "pid"));
  const stop = new AbortController(), stopped = run(`${child}wait`, { signal: stop.signal });
  await expect.poll(() => written("pid")).not.toBe("");
  stop.abort();
  expect(await stopped).toMatchObject({ outcome: "cancelled", code: null });
  await expect.poll(async () => alive(Number(await written("pid")))).toBe(false);
  await rm(join(directory, "pid"));
  expect(await run("sleep 300 >/dev/null 2>&1 & echo $! > pid")).toMatchObject({ outcome: "completed", code: 0 });
  await expect.poll(async () => alive(Number(await written("pid")))).toBe(false);
});

it("ends at the time limit although a child in a session of its own keeps the output open, as a daemon does", async () => {
  const daemon = "const child = require('child_process').spawn('sleep', ['300'], { detached: true, stdio: 'inherit' }); require('fs').writeFileSync('pid', String(child.pid)); child.unref()";
  try {
    expect(await run(`"${process.execPath}" -e "${daemon}"; echo done`, { timeoutMs: 1_500 })).toMatchObject({ outcome: "command_timed_out", timedOut: true, stdout: "done\n" });
  } finally { process.kill(Number(await written("pid")), "SIGKILL"); }
});

it("keeps each stream within its limit as text, whatever the bytes are", async () => {
  expect(await run("printf '\\377\\377\\377\\377'; printf 'a\\303\\251\\303\\251' >&2", { streamBytes: 4 }))
    .toMatchObject({ stdout: "\ufffd", stdoutTruncated: true, stderr: "a\u00e9", stderrTruncated: true });
  expect(await run("head -c 1048577 /dev/zero | tr '\\0' x; head -c 1048576 /dev/urandom >&2")).toMatchObject({ outcome: "completed", stdoutTruncated: true, stderrTruncated: true });
});

it("takes this workspace's secrets out, also when what replaces one is longer", async () => {
  const redact = (text: string) => text.replaceAll("s3", "[redacted]");
  expect(await run("echo $KEY; echo $KEY >&2", { env: { KEY: "s3" }, redact })).toMatchObject({ stdout: "[redacted]\n", stderr: "[redacted]\n" });
  expect(await run("printf s3s3", { redact, streamBytes: 12 })).toMatchObject({ stdout: "[redacted][r", stdoutTruncated: true });
});
