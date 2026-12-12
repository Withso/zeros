import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import {
  BROWSER_PAUSED_ACTION_WAIT_MS,
  BrowserPauseGate,
  browserTakeOverAllowed,
} from "../browser/take-over";

describe("browser take over", () => {
  it("lets actions through at once while nothing is paused", async () => {
    const gate = new BrowserPauseGate();
    await expect(gate.wait()).resolves.toBe("resumed");
    expect(gate.resume()).toBe(false);
  });

  it("holds the agent's actions until Resume", async () => {
    const gate = new BrowserPauseGate();
    expect(gate.pause()).toBe(true);
    expect(gate.pause()).toBe(false);
    const first = gate.wait();
    const second = gate.wait();
    expect(gate.waiting).toBe(2);
    expect(gate.resume()).toBe(true);
    await expect(first).resolves.toBe("resumed");
    await expect(second).resolves.toBe("resumed");
    expect(gate.paused).toBe(false);
    expect(gate.waiting).toBe(0);
  });

  it("releases waiting actions when Stop, the turn's end or a close ends the pause", async () => {
    const gate = new BrowserPauseGate();
    gate.pause();
    const waiting = gate.wait();
    gate.release();
    await expect(waiting).resolves.toBe("released");
    expect(gate.paused).toBe(false);
    // Releasing again is harmless.
    gate.release();
  });

  it("gives up before the engine abandons the request, and stays paused", async () => {
    vi.useFakeTimers();
    try {
      const gate = new BrowserPauseGate();
      gate.pause();
      const waiting = gate.wait();
      vi.advanceTimersByTime(BROWSER_PAUSED_ACTION_WAIT_MS);
      await expect(waiting).resolves.toBe("timeout");
      expect(gate.paused).toBe(true);
      expect(gate.waiting).toBe(0);
      expect(BROWSER_PAUSED_ACTION_WAIT_MS).toBeLessThan(10 * 60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers Take over only while the agent drives a page that is not waiting on an approval", () => {
    const base = { actor: "agent" as const, status: "working" as const, paused: false };
    expect(browserTakeOverAllowed(base)).toBe(true);
    expect(browserTakeOverAllowed({ ...base, status: "ready" })).toBe(true);
    expect(
      browserTakeOverAllowed({ ...base, status: "awaiting-confirmation" }),
    ).toBe(false);
    expect(browserTakeOverAllowed({ ...base, status: "closed" })).toBe(false);
    expect(browserTakeOverAllowed({ ...base, actor: "user" })).toBe(false);
    expect(browserTakeOverAllowed({ ...base, paused: true })).toBe(false);
  });
});

// The browser service needs a live Electron runtime to import; run its real
// tool entry point in an isolated context for the turn's handoff.
describe("the turn's handoff", () => {
  const source = ts.createSourceFile(
    "service.ts",
    readFileSync(new URL("../browser/service.ts", import.meta.url), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  function declaration(name: string): string {
    const node = source.statements.find(
      (statement): statement is ts.FunctionDeclaration =>
        ts.isFunctionDeclaration(statement) && statement.name?.text === name,
    );
    if (!node) throw new Error(`service.ts no longer declares ${name}()`);
    return node.getText(source);
  }
  function loadExecuteTool() {
    const sandbox: Record<string, unknown> = {
      asRecord: (value: unknown) =>
        value && typeof value === "object" ? value : {},
      success: (value: unknown) => ({ success: true, value }),
      failure: (message: string) => ({ success: false, message }),
    };
    vm.runInNewContext(
      ts.transpileModule(
        `${declaration("executeTool")}\nglobalThis.executeTool = executeTool;`,
        { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
      ).outputText,
      sandbox,
    );
    return sandbox.executeTool as (
      record: unknown,
      tool: string,
      args: unknown,
      context: unknown,
    ) => Promise<{ success: boolean }>;
  }

  it("ends a Take over even when the page is already gone", async () => {
    const executeTool = loadExecuteTool();
    const pause = new BrowserPauseGate();
    pause.pause();
    const record = { id: "browser_session_1", lease: null, pause };
    const result = await executeTool(record, "close", {}, {});
    expect(result.success).toBe(true);
    expect(pause.paused).toBe(false);
  });

  it("ends a Take over when the page's renderer was destroyed", async () => {
    const executeTool = loadExecuteTool();
    const pause = new BrowserPauseGate();
    pause.pause();
    const record = {
      id: "browser_session_1",
      lease: { view: { webContents: { isDestroyed: () => true } } },
      pause,
    };
    await executeTool(record, "close", {}, {});
    expect(pause.paused).toBe(false);
    expect(record.lease).toBeNull();
  });
});
