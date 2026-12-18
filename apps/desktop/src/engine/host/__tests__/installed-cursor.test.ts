import { expect, it, vi } from "vitest";
import { cursorAutoTurn } from "../installed-cursor";
vi.mock("node:fs", async load => ({ ...await load<typeof import("node:fs")>() }));

it("uses one Auto send, exposes only the granted tool and refuses a repeated send or tool", async () => {
  const signal = new AbortController().signal;
  const command = vi.fn(async () => ({ output: "synthetic", exitCode: 0 }));
  const close = vi.fn();
  const send = vi.fn(async () => ({ cancel: vi.fn(), wait: async () => ({ status: "finished", result: "fixed" }) }));
  const create = vi.fn(async args => {
    expect(args.model).toEqual({ id: "default" });
    expect(args.tools).toEqual(["mcp"]);
    expect(args.agents).toEqual({});
    expect(args.mcpServers).toEqual({});
    expect(args.local).toMatchObject({ settingSources: [], loadParentRules: false, enableAgentRetries: false, dirs: [] });
    const tool = args.local.customTools.workspace_command;
    expect(Object.keys(args.local.customTools)).toEqual(["workspace_command"]);
    await expect(tool.execute({ command: "early" })).rejects.toThrow();
    send.mockImplementationOnce(async () => {
      await expect(tool.execute({ command: "bad", path: "." })).rejects.toThrow();
      expect(await tool.execute({ command: "run" })).toContain("synthetic");
      await expect(tool.execute({ command: "twice" })).rejects.toThrow();
      return { cancel: vi.fn(), wait: async () => ({ status: "finished", result: "fixed" }) };
    });
    return { send, close };
  });
  const bytes = Buffer.from("synthetic");
  const model = cursorAutoTurn(bytes, create);
  async function drain() {
    for await (const value of model({ prompt: "test", runCommand: command, signal })) expect(value).toBe("fixed");
  }
  await drain();
  await expect(drain()).rejects.toThrow();
  expect(create).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledExactlyOnceWith("test", { limits: { maxSteps: 2, maxOutputTokens: 512 } });
  expect(command).toHaveBeenCalledExactlyOnceWith("run");
  expect(close).toHaveBeenCalledOnce();
  expect(bytes.equals(Buffer.alloc(bytes.length))).toBe(true);
});

it("does not start an agent if the workspace command grant is absent", async () => {
  const create = vi.fn();
  const turn = cursorAutoTurn(Buffer.from("synthetic"), create);
  await expect(turn({ signal: new AbortController().signal, prompt: "test" })[Symbol.asyncIterator]().next()).rejects.toThrow();
  expect(create).not.toHaveBeenCalled();
});

it("keeps an unconfirmed shutdown fatal even if directory removal fails", async () => {
  const { ProviderShutdownError } = await import("../text-turns");
  const io = await import("node:fs");
  const original = io.rmSync;
  const remove = vi.spyOn(io, "rmSync").mockImplementationOnce((...args) => {
    original(...args);
    throw new Error("cleanup");
  });
  const turn = cursorAutoTurn(Buffer.from("synthetic"), async () => ({
    send: async () => { throw new Error("interrupted"); },
    close() { throw new Error("shutdown"); },
  }));
  try {
    await expect(turn({ signal: new AbortController().signal, prompt: "test", runCommand: vi.fn() })[Symbol.asyncIterator]().next())
      .rejects.toBeInstanceOf(ProviderShutdownError);
  } finally { remove.mockRestore(); }
});
