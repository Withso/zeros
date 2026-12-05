import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";

import { spawnStdioAgent } from "../../shared/stdio-process";
import { catalogFromSession, readAntigravityCatalog } from "../catalog";

vi.mock("../../shared/stdio-process", () => ({ spawnStdioAgent: vi.fn() }));
vi.mock("../launch", () => ({
  antigravityAcpArgs: async (apiKeyMode: boolean) => [
    "acp", "--process-per-session", ...(apiKeyMode ? ["--gemini-dir", "/api-key-profile"] : []),
  ],
  antigravityAuthenticateMethod: (env: Record<string, string>) =>
    env.GEMINI_API_KEY ? "gemini-api-key" : undefined,
}));

const session = {
  sessionId: "session",
  models: {
    currentModelId: "gemini-4-neon-high",
    availableModels: [
      { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
      { modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
    ],
  },
  configOptions: [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "gemini-4-neon",
      options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      ],
    },
    {
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      currentValue: "high",
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Extra" },
      ],
    },
    { id: "future-option", type: "future-type", options: { unsupported: [] } },
  ],
  _meta: {
    antigravity: {
      tier: {
        id: "g1-pro-tier",
        name: "Google AI Pro",
        upgradeUri: "https://antigravity.google/g1-upgrade",
      },
    },
  },
};

const probe = { command: "/runtime/antigravity", cwd: "/checkout", env: {} };

function catalogProcess(
  reply: (request: { id: number; method: string; params: unknown }) => Record<string, unknown> | undefined,
) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr: new PassThrough(),
  });
  stdin.on("data", (chunk: Buffer) => {
    const request = JSON.parse(chunk.toString("utf8"));
    const response = reply(request);
    if (response) stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...response }) + "\n");
  });
  const stop = vi.fn(async () => {
    stdin.end();
    stdout.end();
    child.emit("close", 0);
  });
  return {
    child: child as unknown as ChildProcess,
    processGroupId: null,
    exited: Promise.resolve({ code: 0, signal: null }),
    stop,
    stdout,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("reads model families and the current family's effort ladder from the 1.5.23 session shape", () => {
  expect(catalogFromSession(session)).toEqual({
    models: [
      { value: "gemini-4-neon", label: "Gemini 4 Neon", effortLevels: ["low", "high", "xhigh"] },
      { value: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
    ],
    tier: { name: "Google AI Pro", upgradeUri: "https://antigravity.google/g1-upgrade" },
  });
});

it("keeps legacy advertised models when an override omits model config options", () => {
  expect(catalogFromSession({ sessionId: "legacy", models: session.models }).models).toEqual([
    { value: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
    { value: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" },
  ]);
});

it("keeps confirmed inventory and the account plan if optional upgrade metadata changes shape", () => {
  const result = catalogFromSession({
    sessionId: "legacy",
    models: session.models,
    _meta: { antigravity: { tier: { name: "Google AI Pro", upgradeUri: false } } },
  });
  expect(result.models).toHaveLength(2);
  expect(result.tier).toEqual({ name: "Google AI Pro" });
});

it("keeps account plan metadata when an override omits a usable model inventory", () => {
  const result = catalogFromSession({
    sessionId: "legacy",
    models: { availableModels: null },
    _meta: session._meta,
  });
  expect(result.models).toEqual([]);
  expect(result.tier?.name).toBe("Google AI Pro");
});

it("uses each Local account and checkout's launch context without prompting, even across overlapping reads", async () => {
  const checkoutA = { ...probe, cwd: "/local/a", env: { TEST_ACCOUNT: "a" } };
  const checkoutB = { ...probe, cwd: "/org-local/b", env: { TEST_ACCOUNT: "b" } };
  const processes = [checkoutA, checkoutB].map(({ env, cwd }) => {
    const methods: string[] = [];
    const proc = catalogProcess(request => {
      methods.push(request.method);
      switch (request.method) {
        case "initialize":
          expect(request.params).toMatchObject({ protocolVersion: 1, clientCapabilities: {} });
          return { result: { protocolVersion: 1 } };
        case "session/new":
          expect(request.params).toEqual({ cwd, mcpServers: [] });
          return { result: { sessionId: env.TEST_ACCOUNT, models: {
            availableModels: [{ modelId: env.TEST_ACCOUNT, name: env.TEST_ACCOUNT }],
          } } };
        case "session/close":
          expect(request.params).toEqual({ sessionId: env.TEST_ACCOUNT });
          return { error: { code: -32601, message: "Method not found" } };
        default: throw new Error("Unexpected discovery method");
      }
    });
    vi.mocked(spawnStdioAgent).mockReturnValueOnce(proc);
    return { proc, methods };
  });

  const [first, second] = await Promise.all([
    readAntigravityCatalog(checkoutA),
    readAntigravityCatalog(checkoutB),
  ]);

  expect(first.models).toEqual([{ value: "a", label: "a" }]);
  expect(second.models).toEqual([{ value: "b", label: "b" }]);
  expect(spawnStdioAgent).toHaveBeenNthCalledWith(1, { ...checkoutA, args: ["acp", "--process-per-session"] });
  expect(spawnStdioAgent).toHaveBeenNthCalledWith(2, { ...checkoutB, args: ["acp", "--process-per-session"] });
  for (const { proc, methods } of processes) {
    expect(methods).toEqual(["initialize", "session/new", "session/close"]);
    expect(proc.stop).toHaveBeenCalledOnce();
  }
});

it("selects the isolated API-key profile and authenticates before discovering models", async () => {
  const requests: Array<{ method: string; params: unknown }> = [];
  const opts = { ...probe, env: { GEMINI_API_KEY: "fixture-key" } };
  const proc = catalogProcess(request => {
    requests.push(request);
    return { result: request.method === "session/new" ? { sessionId: "api-key-session" } : {} };
  });
  vi.mocked(spawnStdioAgent).mockReturnValue(proc);

  await readAntigravityCatalog(opts);

  expect(spawnStdioAgent).toHaveBeenCalledWith({
    ...opts,
    args: ["acp", "--process-per-session", "--gemini-dir", "/api-key-profile"],
  });
  expect(requests.map(request => request.method)).toEqual([
    "initialize", "authenticate", "session/new", "session/close",
  ]);
  expect(requests[1].params).toEqual({ methodId: "gemini-api-key" });
});

it.each([
  ["Authentication required", "authenticationRequired"],
  ["Account backend unavailable: private provider diagnostic", "unavailable"],
])("classifies %s and discards provider error detail", async (message, reason) => {
  const proc = catalogProcess(request => request.method === "initialize"
    ? { result: { protocolVersion: 1 } }
    : { error: { code: -32000, message, data: { detail: "private provider diagnostic" } } });
  vi.mocked(spawnStdioAgent).mockReturnValue(proc);

  const error = await readAntigravityCatalog(probe).catch((error: unknown) => error);
  expect(error).toMatchObject({ reason });
  expect(JSON.stringify(error)).not.toContain("private provider diagnostic");
  expect(String(error)).not.toContain("private provider diagnostic");
  expect(proc.stop).toHaveBeenCalledOnce();
});

it("applies one deadline across initialization and session discovery", async () => {
  vi.useFakeTimers();
  const proc = catalogProcess(() => undefined);
  vi.mocked(spawnStdioAgent).mockReturnValue(proc);
  const result = readAntigravityCatalog(probe).catch((error: unknown) => error);

  await vi.advanceTimersByTimeAsync(30_000);
  proc.stdout.write('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n');
  await vi.advanceTimersByTimeAsync(15_000);

  expect(proc.stop).toHaveBeenCalledOnce();
  await expect(result).resolves.toMatchObject({ reason: "unavailable" });
});

it("rejects excess discovery output without accepting a later result", async () => {
  const proc = catalogProcess(request => ({ result: request.method === "initialize" ? {} : session }));
  vi.mocked(spawnStdioAgent).mockImplementationOnce(() => {
    proc.stdout.write("x".repeat(1024 * 1024 + 1) + "\n");
    return proc;
  });

  await expect(readAntigravityCatalog(probe)).rejects.toMatchObject({ reason: "unavailable" });
  expect(proc.stop).toHaveBeenCalledOnce();
});
