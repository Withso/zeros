import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openCodeDescriptor } from "../descriptor";
import { OPENCODE_HOST_QUESTIONS_ENV } from "../permission-defaults";

vi.mock("../../shared/login-shell-path", () => ({ buildSpawnEnvWithLoginPath: (env: object) => ({ ...env }) }));

type Input = { command: string; workdir?: string; background?: boolean; timeout?: number };
type Call = { signal: AbortSignal; progress(update: { shellID: string }): Promise<void> };
type Tool = {
  id: string;
  options: { codemode: false | { pinned: true }; namespace?: string };
  execute(input: Input, call: Call): Promise<{ metadata: { status: string }; content: string[] }>;
};
type Permission = { action: string; effect: string };

const finished = { metadata: { status: "completed" }, content: ["result"] };
const detached = { metadata: { status: "running" }, content: ["You will be notified automatically"] };
let root: string;
const directories = new Set<string>();

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zeros-opencode-shell-"));
  vi.stubEnv("ZEROS_DATA_DIR", root);
  vi.useFakeTimers();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const dir of directories) await chmod(dir, 0o700);
  directories.clear();
  await rm(root, { recursive: true, force: true });
});

// Load the exact plugins selected by the descriptor, without starting OpenCode.
async function profile(host: boolean, full = false) {
  const { env } = await openCodeDescriptor.launch({ cwd: root, env: host ? { [OPENCODE_HOST_QUESTIONS_ENV]: "1" } : {} });
  const signal = new AbortController();
  const call = { signal: signal.signal, progress: vi.fn(async () => {}) };
  const native = vi.fn<Tool["execute"]>(async () => finished);
  const shell: Tool = { id: "shell", options: { codemode: full ? { pinned: true } : false }, execute: native };
  const read: Tool = { id: "read", options: { codemode: { pinned: true } }, execute: native };
  const external: Tool = { ...read, id: "other_shell", options: { ...read.options, namespace: "other" } };
  const tools = [shell, read, external];
  const editor = {
    list: () => tools,
    update: (id: string, apply: (tool: Tool) => void) => apply(tools.find(tool => tool.id === id)!),
    remove: (id: string) => tools.splice(tools.findIndex(tool => tool.id === id), 1),
  };
  let evaluate = (_event: Permission) => {};
  for (const url of JSON.parse(env.OPENCODE_CONFIG_CONTENT).plugins) {
    const dir = fileURLToPath(url);
    directories.add(dir);
    const plugin = await import(pathToFileURL(join(dir, "index.mjs")).href);
    await plugin.default.setup({
      agent: { transform: () => {} }, mcp: { transform: () => {} },
      permission: { hook: (_name: string, hook: typeof evaluate) => { evaluate = hook; } },
      tool: { transform: (apply: (draft: typeof editor) => void) => apply(editor) },
    });
  }
  return { shell, tools, native, signal, call, evaluate };
}

// OpenCode 2.4.4's direct shell detaches on background or expiry, including the
// default two-minute wait. Its progress with a shell ID comes after approval.
const command = (duration: number): Tool["execute"] => async (input, call) => {
  await call.progress({ shellID: "command" });
  if (input.background) return detached;
  const wait = input.timeout || 120_000;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(duration < wait ? finished : detached), Math.min(duration, wait));
    call.signal.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new Error("Interrupted"));
    }, { once: true });
  });
};

it.each([
  ["short", {}, 10],
  ["automatic background", {}, 180_000],
  ["explicit background", { background: true }, 180_000],
  ["foreground wait", { timeout: 240_000 }, 180_000],
  ["default wait of zero", { timeout: 0 }, 180_000],
] as const)("returns the native result in the same call for %s", async (_, options, duration) => {
  const { shell, native, call } = await profile(true);
  native.mockImplementation(command(duration));
  const result = shell.execute({ command: "example", ...options }, call);
  await vi.advanceTimersByTimeAsync(duration);
  expect(await result).toBe(finished);
  expect(native).toHaveBeenCalledTimes(1);
  expect(call.progress).toHaveBeenCalledWith({ shellID: "command" });
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps only the native shell direct under Full Code Mode", async () => {
  const host = await profile(true, true);
  expect(host.shell.options.codemode).toBe(false);
  expect(host.tools.map(tool => tool.id)).toEqual(["shell", "read", "other_shell"]);
  for (const tool of host.tools.slice(1)) {
    expect(tool.execute).toBe(host.native);
    expect(tool.options.codemode).toEqual({ pinned: true });
  }
});

it("leaves a separately selected Local profile alone after a host launch", async () => {
  await profile(true, true);
  const local = await profile(false, true);
  expect(local.shell.options.codemode).toEqual({ pinned: true });
  expect(local.shell.execute).toBe(local.native);
});

it("still asks for the original command and preserves denial before any progress", async () => {
  const { shell, evaluate, native, call } = await profile(true);
  const error = new Error("Declined");
  native.mockRejectedValue(error);
  for (const effect of ["allow", "ask", "deny"]) {
    const event = { action: "shell", effect };
    await evaluate(event);
    expect(event.effect).toBe(effect === "deny" ? "deny" : "ask");
  }
  const input = { command: "example", workdir: "folder", background: true };
  await expect(shell.execute(input, call)).rejects.toBe(error);
  expect(native).toHaveBeenCalledWith(expect.objectContaining({ command: input.command, workdir: input.workdir, background: false }), expect.anything());
  expect(call.progress).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([[500, 500], [900_000, 480_000]])("interrupts a command with timeout %i after approval and reports the limit", async (timeout, limit) => {
  const { shell, native, call } = await profile(true);
  native.mockImplementation(async (input, context) => {
    await new Promise(resolve => setTimeout(resolve, 600_000));
    return command(1_000_000)(input, context);
  });
  const result = shell.execute({ command: "example", timeout, background: true }, call);
  const outcome = result.catch(error => error);
  await vi.advanceTimersByTimeAsync(600_000 + limit - 1);
  const delegated = native.mock.calls[0]![1];
  expect(delegated.signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(delegated.signal.aborted).toBe(true);
  expect(await outcome).toMatchObject({ message: expect.stringMatching(/timed out/i) });
  expect(vi.getTimerCount()).toBe(0);
});

it("forwards Stop to the running command and clears the timer", async () => {
  const { shell, native, call, signal } = await profile(true);
  native.mockImplementation(command(180_000));
  const result = shell.execute({ command: "example" }, call);
  await vi.advanceTimersByTimeAsync(1);
  signal.abort();
  await expect(result).rejects.toThrow(/stopped/i);
  expect(vi.getTimerCount()).toBe(0);
});

it("does not promise a later reply if the provider hands off a running command anyway", async () => {
  const { shell, native, call } = await profile(true);
  native.mockResolvedValue(detached);
  await expect(shell.execute({ command: "example" }, call)).rejects.toThrow(/still running/i);
});

it("forwards Stop while approval is pending without starting a command", async () => {
  const { shell, native, call, signal } = await profile(true);
  native.mockImplementation((_, context) => new Promise((_, reject) => {
    context.signal.addEventListener("abort", () => reject(new Error("Stopped before approval")), { once: true });
  }));
  const result = shell.execute({ command: "example" }, call);
  signal.abort();
  await expect(result).rejects.toThrow(/stopped/i);
  expect(call.progress).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["Stop", "deadline"])("never reports an interrupted native result as success after %s", async cause => {
  const { shell, native, call, signal } = await profile(true);
  native.mockImplementation(async (_, context) => {
    await context.progress({ shellID: "command" });
    return new Promise(resolve => context.signal.addEventListener("abort", () => resolve({
      metadata: { status: "completed" }, content: ["Interrupted"],
    }), { once: true }));
  });
  const outcome = shell.execute({ command: "example", timeout: 100 }, call).catch(error => error);
  await vi.advanceTimersByTimeAsync(1);
  if (cause === "Stop") signal.abort();
  else await vi.advanceTimersByTimeAsync(100);
  expect(await outcome).toMatchObject({ message: expect.stringMatching(cause === "Stop" ? /stopped/i : /timed out/i) });
  expect(vi.getTimerCount()).toBe(0);
});
