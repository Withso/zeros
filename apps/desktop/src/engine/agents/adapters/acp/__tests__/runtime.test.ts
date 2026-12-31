import { execFile, execFileSync, fork, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { lockOwnerIdentity } from "../../../../../../../../scripts/exclusive-file-lock.mjs";
import { acpRuntimeLocation, onAcpInstall, resolveAcpRuntime } from "../runtime";

const darwinTool = vi.hoisted(() => ({ run: undefined as
  ((file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>) | undefined,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const execute = promisify(original.execFile);
  const execFile = Object.assign(original.execFile.bind(null), {
    [promisify.custom]: (file: string, args: string[], options?: import("node:child_process").ExecFileOptions) =>
      darwinTool.run && (file === "/usr/bin/codesign" || file === "/usr/bin/xattr")
        ? darwinTool.run(file, args)
        : execute(file, args, options ?? {}),
  });
  return { ...original, execFile };
});

const execute = promisify(execFile);
const platform = process.platform + "-" + process.arch;
const executablePath = "package/bin/fixture";
const installerFixture = fileURLToPath(new URL("./runtime-installer.mjs", import.meta.url));
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zeros-acp-runtime-"));
  vi.stubEnv("ZEROS_DATA_DIR", root);
});

afterEach(async () => {
  darwinTool.run = undefined;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await execute("chmod", ["-R", "u+rwX", root]);
  await rm(root, { recursive: true, force: true });
});

function descriptor(integrity: string) {
  return {
    id: "fixture",
    runtime: {
      version: "2.12.1",
      minimumVersion: "2.3.1",
      targets: {
        [platform]: { executablePath, archiveUrl: "https://runtime.example/fixture.tgz", integrity },
      },
    },
  };
}

async function archive(version: string) {
  const executable = join(root, executablePath);
  await mkdir(dirname(executable), { recursive: true });
  await writeFile(executable, `#!/bin/sh\necho fixture-${version}\n`);
  await chmod(executable, 0o755);
  await execute("tar", ["-czf", join(root, "fixture.tgz"), "-C", root, executablePath]);
  const bytes = await readFile(join(root, "fixture.tgz"));
  const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
  return { bytes: new Uint8Array(bytes), integrity };
}

function startInstaller(provider: ReturnType<typeof descriptor>) {
  const child = fork(installerFixture, [JSON.stringify(provider), join(root, "fixture.tgz")], {
    execArgv: ["--import", "tsx"],
    env: { PATH: process.env.PATH, ZEROS_DATA_DIR: root },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  const progress: string[] = [];
  const errors: string[] = [];
  child.on("message", message => { if (typeof message === "string") progress.push(message); });
  child.on("error", error => errors.push(error.message));
  child.stderr?.setEncoding("utf8").on("data", text => errors.push(text));
  const closed = new Promise<number | null>(resolve => child.once("close", resolve));
  return { child, progress, errors, closed };
}

it("probes the absolute override and rejects an older version without downloading a pin", async () => {
  const exe = join(root, "override");
  await writeFile(exe, "#!/bin/sh\necho provider-2.12.1\n", { mode: 0o700 });
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const provider = descriptor("unused");
  await expect(resolveAcpRuntime(provider, exe)).resolves.toEqual({ executable: exe, version: "2.12.1" });
  provider.runtime.minimumVersion = "3.0.0";
  await expect(resolveAcpRuntime(provider, exe)).rejects.toThrow(/3\.0\.0/);
  await expect(resolveAcpRuntime(provider, "relative")).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

it("checks the version with this process's own home and nothing else of its environment", async () => {
  const exe = join(root, "override"), seen = join(root, "seen");
  await writeFile(exe, `#!/bin/sh\necho "$HOME|$FIXTURE_SECRET" > '${seen}'\necho provider-2.12.1\n`, { mode: 0o700 });
  vi.stubEnv("HOME", root);
  vi.stubEnv("FIXTURE_SECRET", "secret");
  await resolveAcpRuntime(descriptor("unused"), exe);
  expect(await readFile(seen, "utf8")).toBe(`${root}|\n`);
});

it("shares an in-flight verified installation, makes it read-only, and reuses it offline", async () => {
  const { bytes, integrity } = await archive("2.12.1");
  const provider = descriptor(integrity);
  const fetch = vi.fn(async () => new Response(bytes));
  vi.stubGlobal("fetch", fetch);
  const [first, second] = await Promise.all([resolveAcpRuntime(provider), resolveAcpRuntime(provider)]);
  expect(first).toEqual(second);
  expect(first.executable).toEqual(join(root, "agent-runtimes", "fixture", "2.12.1", platform, executablePath));
  expect(fetch).toHaveBeenCalledTimes(1);
  expect((await stat(first.executable)).mode & 0o222).toBe(0);
  expect((await stat(dirname(first.executable))).mode & 0o222).toBe(0);
  fetch.mockRejectedValue(new Error("offline"));
  await expect(resolveAcpRuntime(provider)).resolves.toEqual(first);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("serializes cold installation across two engine processes", async () => {
  const { integrity } = await archive("2.12.1");
  const provider = descriptor(integrity);
  const first = startInstaller(provider);
  const installers = [first];
  try {
    await vi.waitFor(() => expect(first.progress).toContain("download"), { timeout: 5000 });
    const second = startInstaller(provider);
    installers.push(second);
    await vi.waitFor(() => expect(second.progress).toContain("cache miss"), { timeout: 5000 });
    for (const { child } of installers) child.send("serve");
    for (const { closed, errors } of installers) expect(await closed, errors.join("\n")).toBe(0);
    expect(installers.flatMap(({ progress }) => progress).filter(event => event === "download")).toHaveLength(1);
    const { root: installed, executable } = acpRuntimeLocation(provider);
    expect(await readdir(dirname(installed))).toEqual([platform]);
    expect((await stat(executable)).mode & 0o222).toBe(0);
  } finally {
    for (const { child } of installers) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    await Promise.all(installers.map(({ closed }) => closed));
  }
});

// After a power loss the PID an install lock names is likely alive again as
// another process; waiting for it would block the install for six minutes.
it("takes over an install lock whose live PID now names another run", async () => {
  const { bytes, integrity } = await archive("2.12.1");
  const provider = descriptor(integrity);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(bytes)));
  const location = acpRuntimeLocation(provider);
  await mkdir(dirname(location.root), { recursive: true });
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  try {
    await new Promise(resolve => holder.once("spawn", resolve));
    const identity = lockOwnerIdentity();
    // Written an hour before that process started, in the same boot.
    await writeFile(location.root + ".lock", JSON.stringify({ pid: holder.pid, token: "earlier", at: Date.now() - 3_600_000,
      machineBoot: identity.machineBoot, started: identity.started === null ? null : "1" }));
    await expect(resolveAcpRuntime(provider)).resolves.toEqual({ executable: location.executable, version: "2.12.1" });
  } finally {
    holder.kill();
  }
}, 15_000);

it("rejects corrupted bytes without publishing them and retries cleanly", async () => {
  const { bytes, integrity } = await archive("2.12.1");
  const provider = descriptor(integrity);
  const fetch = vi.fn(async () => new Response(bytes)).mockResolvedValueOnce(new Response("corrupt"));
  vi.stubGlobal("fetch", fetch);
  const location = acpRuntimeLocation(provider);
  await expect(resolveAcpRuntime(provider)).rejects.toThrow(/checksum|integrity/i);
  expect(await readdir(dirname(location.root))).toEqual([]);
  await expect(resolveAcpRuntime(provider)).resolves.toEqual({ executable: location.executable, version: "2.12.1" });
});

it("validates the executable version before publishing the pinned directory", async () => {
  const { bytes, integrity } = await archive("2.10.0");
  const provider = descriptor(integrity);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(bytes)));
  await expect(resolveAcpRuntime(provider)).rejects.toThrow(/version/i);
  await expect(stat(acpRuntimeLocation(provider).root)).rejects.toMatchObject({ code: "ENOENT" });
});

it.runIf(process.platform === "darwin")("passes an inline signing requirement to codesign", async () => {
  const { bytes, integrity } = await archive("2.12.1");
  const provider = descriptor(integrity);
  const target = provider.runtime.targets[platform]!;
  const pinned = {
    ...provider,
    runtime: { ...provider.runtime, targets: { [platform]: { ...target, macosTeamId: "ABCDE12345" } } },
  };
  vi.stubGlobal("fetch", vi.fn(async () => new Response(bytes)));
  const run = vi.fn(async (tool: string, args: string[]) => {
    if (tool === "/usr/bin/xattr") {
      expect((await stat(args.at(-1)!)).mode & 0o777).toBe(0o600);
      execFileSync(tool, args);
    }
    return { stdout: "", stderr: "" };
  });
  darwinTool.run = run;
  const { executable } = await resolveAcpRuntime(pinned);
  expect((await stat(executable)).mode & 0o777).toBe(0o555);
  expect(execFileSync("/usr/bin/xattr", ["-p", "com.apple.quarantine", executable], { encoding: "utf8" })).toContain(";Zeros;");
  expect(run).toHaveBeenNthCalledWith(1, "/usr/bin/codesign", [
    "--verify", "--strict", "-R", '=anchor apple generic and certificate leaf[subject.OU] = "ABCDE12345"', expect.any(String),
  ]);
  expect(run).toHaveBeenNthCalledWith(2, "/usr/bin/xattr", [
    "-w", "com.apple.quarantine", expect.any(String), expect.any(String),
  ]);
});

it("rejects unsafe archive member paths and cleartext URLs before fetching", async () => {
  const provider = descriptor("unused");
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await expect(resolveAcpRuntime({
    ...provider,
    runtime: { ...provider.runtime, targets: { [platform]: { ...provider.runtime.targets[platform]!, executablePath: "../other" } } },
  })).rejects.toThrow();
  await expect(resolveAcpRuntime({
    ...provider,
    runtime: { ...provider.runtime, targets: { [platform]: { ...provider.runtime.targets[platform]!, archiveUrl: "http://runtime.example/archive" } } },
  })).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps a slow transfer alive on data, shares the current percent and clears it after installation", async () => {
  const { bytes, integrity } = await archive("2.12.1");
  const provider = { ...descriptor(integrity), id: "opencode" };
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const fetch = vi.fn(async (_url: string, { signal }: { signal: AbortSignal }) => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller;
      signal.addEventListener("abort", () => controller.error(signal.reason));
    },
  }), { headers: { "content-length": String(bytes.length) } }));
  vi.stubGlobal("fetch", fetch);
  const updates: unknown[] = [];
  const off = onAcpInstall((id, progress) => updates.push([id, progress]));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const first = resolveAcpRuntime(provider);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    for (let i = 0; i < 8; i++) {
      await vi.advanceTimersByTimeAsync(55_000);
      stream.enqueue(bytes.slice(i, i + 1));
      await new Promise(resolve => setImmediate(resolve));
    }
    const end = Math.ceil(bytes.length * 0.6);
    stream.enqueue(bytes.slice(8, end));
    await vi.waitFor(() => expect(updates.at(-1)).toEqual(["opencode", 60]));
    const late = vi.fn();
    onAcpInstall(late)();
    expect(late).toHaveBeenCalledWith("opencode", 60);
    const second = resolveAcpRuntime(provider);
    await new Promise(resolve => setImmediate(resolve));
    stream.enqueue(bytes.slice(end));
    stream.close();
    await Promise.all([first, second]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(updates.slice(-2)).toEqual([["opencode", "installing"], ["opencode", null]]);
  } finally { off(); vi.useRealTimers(); }
});

it("shows no made-up percent and fails only after a whole silent minute, then retries from scratch", async () => {
  const { bytes, integrity } = await archive("2.12.1");
  const provider = { ...descriptor(integrity), id: "antigravity" };
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const fetch = vi.fn(async (_url: string, { signal }: { signal: AbortSignal }) => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller;
      signal.addEventListener("abort", () => controller.error(signal.reason));
    },
  })));
  vi.stubGlobal("fetch", fetch);
  const updates: unknown[] = [];
  const off = onAcpInstall((id, progress) => updates.push([id, progress]));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const failed = expect(resolveAcpRuntime(provider)).rejects.toThrow("Couldn’t download Antigravity. Nothing arrived for a minute. Check your connection.");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(50_000);
    stream.enqueue(bytes.slice(0, 5));
    await new Promise(resolve => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(updates.at(-1)).toEqual(["antigravity", "downloading"]);
    await vi.advanceTimersByTimeAsync(1);
    await failed;
    expect(updates.at(-1)).toEqual(["antigravity", null]);
    fetch.mockResolvedValueOnce(new Response(bytes));
    await resolveAcpRuntime(provider);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally { off(); vi.useRealTimers(); }
});

it.each([["ENOSPC", "Not enough space on this Mac"], ["ENOTFOUND", "Check your connection"]])("explains %s without exposing the transport error", async (code, message) => {
  vi.stubGlobal("fetch", async () => { throw Object.assign(new Error("fetch failed"), { code }); });
  await expect(resolveAcpRuntime({ ...descriptor("unused"), id: "opencode" })).rejects.toThrow(message);
});
