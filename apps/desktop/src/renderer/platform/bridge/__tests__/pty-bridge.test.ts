import { describe, it, expect, vi } from "vitest";
import { terminalEchoMetrics } from "../terminal-echo-metrics";
import {
  bridgePtyCommand,
  bridgePtyCreate,
  bridgePtyWrite,
  bridgePtyResize,
  bridgePtyKill,
  bridgePtyList,
  bridgePtyProcessCensus,
  bridgePtyProcessPids,
  bridgePtyStopCommand,
  bridgePtyTerminals,
  subscribeBridgePtyData,
  subscribeBridgePtyExit,
  subscribeBridgePtyTerminalsChanged,
} from "../pty-bridge";
import { RuntimeClient } from "../ws-client";

describe("pty-bridge", () => {
  it("bridgePtyCreate sends PTY_CREATE and maps PTY_CREATED → PtySessionInfo", async () => {
    let sent: { type?: string } = {};
    const bridge = {
      request: async (m: { type: string }) => {
        sent = m;
        return {
          type: "PTY_CREATED",
          requestId: "r",
          sessionId: "s1",
          pid: 42,
          cwd: "/w",
          cols: 80,
          rows: 24,
        };
      },
    } as unknown as RuntimeClient;
    const info = await bridgePtyCreate(bridge, {
      sessionId: "s1",
      cwd: "/w",
      cols: 80,
      rows: 24,
    });
    expect(sent.type).toBe("PTY_CREATE");
    expect(info).toMatchObject({
      sessionId: "s1",
      pid: 42,
      cwd: "/w",
      shell: "",
      cols: 80,
      rows: 24,
    });
    expect((info as { replay?: string }).replay).toBeUndefined();
    expect((info as { reattached?: boolean }).reattached).toBeUndefined();
  });

  it.each([undefined, 1_700_000_000_000])("bridgePtyCreate preserves a reattach snapshot with timestamp %s", async (replayObservedAt) => {
    const bridge = {
      request: async () => ({
        type: "PTY_CREATED",
        requestId: "r",
        sessionId: "s2",
        pid: 7,
        cwd: "/w",
        cols: 80,
        rows: 24,
        reattached: true,
        replay: "\x1b[2JHELLO",
        replayTruncated: false,
        replayBytes: 9,
        ...(replayObservedAt === undefined ? {} : { replayObservedAt }),
      }),
    } as unknown as RuntimeClient;
    const info = await bridgePtyCreate(bridge, {
      sessionId: "s2",
      cwd: "/w",
      cols: 80,
      rows: 24,
    });
    expect(info).toMatchObject({
      sessionId: "s2",
      reattached: true,
      replay: "\x1b[2JHELLO",
      replayTruncated: false,
      replayBytes: 9,
      replayObservedAt,
    });
  });

  it("bridgePtyCreate returns null on a failed/denied request (timeout)", async () => {
    const bridge = {
      request: async () => {
        throw new Error("timeout");
      },
    } as unknown as RuntimeClient;
    expect(
      await bridgePtyCreate(bridge, {
        sessionId: "s",
        cwd: "/",
        cols: 1,
        rows: 1,
      }),
    ).toBeNull();
  });

  it.each([
    { type: "ERROR", message: "Cloud workspace access revoked" },
    { type: "PTY_EXIT", sessionId: "s", exitCode: null, signal: null },
    {
      type: "PTY_CREATED",
      sessionId: "other",
      pid: 1,
      cwd: "/w",
      cols: 80,
      rows: 24,
    },
  ])(
    "does not treat a denial or another session's reply as a created terminal",
    async (response) => {
      const bridge = {
        request: async () => response,
      } as unknown as RuntimeClient;
      await expect(
        bridgePtyCreate(bridge, {
          sessionId: "s",
          cwd: "/w",
          cols: 80,
          rows: 24,
        }),
      ).resolves.toBeNull();
    },
  );

  it("write/resize/kill fire the right fire-and-forget messages", () => {
    const sent: Array<{ type: string }> = [];
    const bridge = {
      send: (m: { type: string }) => sent.push(m),
    } as unknown as RuntimeClient;
    bridgePtyWrite(bridge, { sessionId: "s", data: "ls\n" });
    bridgePtyWrite(bridge, { sessionId: "s", data: "\x1b[1;1R", inputSource: "auto" });
    bridgePtyResize(bridge, { sessionId: "s", cols: 120, rows: 40 });
    bridgePtyKill(bridge, { sessionId: "s" });
    expect(sent).toEqual([
      { type: "PTY_WRITE", sessionId: "s", data: "ls\n" },
      { type: "PTY_WRITE", sessionId: "s", data: "\x1b[1;1R", inputSource: "auto" },
      { type: "PTY_RESIZE", sessionId: "s", cols: 120, rows: 40 },
      { type: "PTY_KILL", sessionId: "s" },
    ]);
  });

  it("subscriptions map PTY_DATA / PTY_EXIT and return the unsubscribe fn", () => {
    let dataCb: ((m: unknown) => void) | null = null;
    let exitCb: ((m: unknown) => void) | null = null;
    const off = () => {};
    const bridge = {
      on: (type: string, h: (m: unknown) => void) => {
        if (type === "PTY_DATA") dataCb = h;
        if (type === "PTY_EXIT") exitCb = h;
        return off;
      },
    } as unknown as RuntimeClient;

    const data: unknown[] = [];
    const unsub = subscribeBridgePtyData(bridge, (e) => data.push(e));
    dataCb!({ type: "PTY_DATA", sessionId: "s1", data: "out" });
    expect(data).toEqual([{ sessionId: "s1", data: "out" }]);
    expect(unsub).toBe(off);
    const answered = vi.spyOn(terminalEchoMetrics, "output");
    dataCb!({ type: "PTY_DATA", sessionId: "s1", data: "", clear: true });
    expect(data.at(-1)).toEqual({ sessionId: "s1", data: "", clear: true });
    expect(answered).not.toHaveBeenCalled();

    const exits: unknown[] = [];
    subscribeBridgePtyExit(bridge, (e) => exits.push(e));
    exitCb!({
      type: "PTY_EXIT",
      sessionId: "s1",
      exitCode: null,
      signal: null,
      reason: "spawn-failed",
    });
    expect(exits).toEqual([
      {
        sessionId: "s1",
        exitCode: null,
        signal: null,
        reason: "spawn-failed",
      },
    ]);
  });

  it("bridgePtyProcessPids returns only the local engine PTY root PIDs", async () => {
    const bridge = {
      request: async () => ({
        type: "PTY_LIST_RESULT",
        requestId: "r",
        terminals: [],
        processPids: [101, 202],
      }),
    } as unknown as RuntimeClient;

    await expect(bridgePtyProcessPids(bridge)).resolves.toEqual([101, 202]);
  });

  it("bridgePtyProcessCensus keeps valid workspace labels and tolerates an older engine", async () => {
    const labelled = {
      request: async () => ({
        terminals: [],
        processPids: [101],
        processWorkspaces: [
          { pid: 101, workspace: "w-310 · zeros" },
          { pid: 202, workspace: "w-7" },
          { pid: 303, workspace: "/Users/dev/zeros" },
          { pid: 0, workspace: "w-1" },
        ],
      }),
    } as unknown as RuntimeClient;
    const older = {
      request: async () => ({ terminals: [], processPids: [101] }),
    } as unknown as RuntimeClient;

    const census = await bridgePtyProcessCensus(labelled);
    expect(census.pids).toEqual([101]);
    expect([...census.workspaces]).toEqual([[101, "w-310 · zeros"], [202, "w-7"]]);
    expect((await bridgePtyProcessCensus(older)).workspaces.size).toBe(0);
  });

  it("keeps the legacy native-shape PTY list empty", async () => {
    await expect(bridgePtyList({} as RuntimeClient)).resolves.toEqual([]);
  });

  it("treats a missing or invalid PTY process census as unavailable, not empty", async () => {
    const missing = {
      request: async () => ({ terminals: [] }),
    } as unknown as RuntimeClient;
    const invalid = {
      request: async () => ({ terminals: [], processPids: [101, -1, 2.5] }),
    } as unknown as RuntimeClient;

    await expect(bridgePtyProcessPids(missing)).rejects.toThrow(
      "no local process PID snapshot",
    );
    await expect(bridgePtyProcessPids(invalid)).rejects.toThrow(
      "invalid local process PID",
    );
  });

  it("bridgePtyTerminals sends PTY_LIST and returns the shared terminal list", async () => {
    let sent: { type?: string; workspaceId?: string } = {};
    const bridge = {
      request: async (m: { type: string; workspaceId?: string }) => {
        sent = m;
        return {
          type: "PTY_LIST_RESULT",
          requestId: "r",
          terminals: [
            { sessionId: "t1", workspaceId: "ws1", cwd: "/w/1", createdAt: 1 },
            { sessionId: "t2", workspaceId: "ws1", cwd: "/w/2", createdAt: 2 },
          ],
        };
      },
    } as unknown as RuntimeClient;
    const terms = await bridgePtyTerminals(bridge, "ws1");
    expect(sent.type).toBe("PTY_LIST");
    expect(sent.workspaceId).toBe("ws1");
    expect(terms.map((t) => t.sessionId)).toEqual(["t1", "t2"]);
  });

  it("bridgePtyTerminals rejects a failed request so callers retain prior rows", async () => {
    const bridge = {
      request: async () => {
        throw new Error("timeout");
      },
    } as unknown as RuntimeClient;
    await expect(bridgePtyTerminals(bridge)).rejects.toThrow("timeout");
  });

  it("subscribeBridgePtyTerminalsChanged fires the handler on the push", () => {
    let cb: ((m: unknown) => void) | null = null;
    const off = () => {};
    const bridge = {
      on: (type: string, h: (m: unknown) => void) => {
        if (type === "PTY_TERMINALS_CHANGED") cb = h;
        return off;
      },
    } as unknown as RuntimeClient;
    let fired = 0;
    const unsub = subscribeBridgePtyTerminalsChanged(bridge, () => {
      fired++;
    });
    cb!({ type: "PTY_TERMINALS_CHANGED" });
    expect(fired).toBe(1);
    expect(unsub).toBe(off);
  });
});

describe("a terminal that starts with a command", () => {
  const args = { sessionId: "pty-1", cwd: "/w", cols: 80, rows: 18 };
  const engine = (reply: unknown) => {
    const request = vi.fn(async () => reply), requestConnected = vi.fn(async () => reply), send = vi.fn();
    return { bridge: { request, requestConnected, send } as unknown as RuntimeClient, request, requestConnected, send };
  };

  it("starts one, finds it again, and stops its command", async () => {
    const state = { output: "hi\r\n", end: { exitCode: 0 } };
    const { bridge, request, requestConnected, send } = engine({ type: "PTY_CREATED", sessionId: "pty-1", command: state });
    expect(await bridgePtyCommand(bridge, { ...args, command: { run: "echo hi" } })).toEqual({ sessionId: "pty-1", state });
    expect(await bridgePtyCommand(bridge, { ...args, command: { attach: true } })).toEqual({ sessionId: "pty-1", state });
    expect([request, requestConnected].map(sent => sent.mock.calls.map(([message]: unknown[]) => message))).toEqual([
      [{ type: "PTY_CREATE", ...args, command: { run: "echo hi" } }], [{ type: "PTY_CREATE", ...args, command: { attach: true } }],
    ]);
    bridgePtyStopCommand(bridge, { sessionId: "pty-1" });
    expect(send).toHaveBeenCalledWith({ type: "PTY_KILL", sessionId: "pty-1", stop: true });
  });

  it.each([
    [{ type: "PTY_EXIT", sessionId: "pty-1", requestId: "r", exitCode: null, signal: null, reason: "not-found" }, "not-found"],
    [{ type: "PTY_EXIT", sessionId: "pty-1", requestId: "r", exitCode: null, signal: null, reason: "spawn-failed" }, "failed"],
    // An older engine that ignores the command.
    [{ type: "PTY_CREATED", sessionId: "pty-1", pid: 1, cwd: "/w", cols: 80, rows: 18 }, "failed"],
  ])("says why there is none: %o", async (reply, refused) => {
    expect(await bridgePtyCommand(engine(reply).bridge, { ...args, command: { run: "x" } })).toEqual({ refused });
  });

  it("takes a command back that waits for its connection, once it was stopped or nobody waits any more", async () => {
    const client = new RuntimeClient({ kind: "local" }), sent = vi.fn(), stopped = new AbortController();
    vi.spyOn(client, "connect").mockResolvedValue();
    const start = (signal?: AbortSignal) => bridgePtyCommand(client, { ...args, command: { run: "rm -rf build" }, signal }, 200);
    const starts = [start(stopped.signal), start()];
    stopped.abort();
    expect(await Promise.all(starts)).toEqual([{ refused: "unanswered" }, { refused: "unanswered" }]);
    Object.assign(client, { ws: { readyState: 1, send: sent, close: () => {} } });
    (client as unknown as { flushQueue(): void }).flushQueue();
    expect(sent).not.toHaveBeenCalled();
    client.dispose();
  });

  it("doesn't take a lost connection for an answer", async () => {
    const bridge = { requestConnected: async () => { throw new Error("closed"); } } as unknown as RuntimeClient;
    expect(await bridgePtyCommand(bridge, { ...args, command: { attach: true } })).toEqual({ refused: "unanswered" });
  });

  it("shows it as an ordinary terminal, or says that it is gone", async () => {
    const created = engine({ type: "PTY_CREATED", sessionId: "pty-1", pid: 4, cwd: "/w", cols: 80, rows: 18, reattached: true, replay: "hi" });
    expect(await bridgePtyCreate(created.bridge, { ...args, show: true })).toMatchObject({ pid: 4, replay: "hi" });
    const gone = engine({ type: "PTY_EXIT", sessionId: "pty-1", requestId: "r", exitCode: null, signal: null, reason: "not-found" });
    expect(await bridgePtyCreate(gone.bridge, { ...args, show: true })).toMatchObject({ sessionId: "pty-1", missing: true });
    expect(await bridgePtyCreate(gone.bridge, args)).toBeNull();
  });

  it("tells the command's output and end from the shell's, and a refusal from a terminal that ended", () => {
    const heard: Record<string, (message: unknown) => void> = {}, data: unknown[] = [], exits: unknown[] = [];
    const bridge = { on: (type: string, handler: (message: unknown) => void) => { heard[type] = handler; return () => {}; } } as unknown as RuntimeClient;
    subscribeBridgePtyData(bridge, event => data.push(event));
    subscribeBridgePtyExit(bridge, event => exits.push(event));
    heard.PTY_DATA!({ type: "PTY_DATA", sessionId: "pty-1", data: "motd" });
    heard.PTY_DATA!({ type: "PTY_DATA", sessionId: "pty-1", data: "hi", command: true });
    heard.PTY_DATA!({ type: "PTY_DATA", sessionId: "pty-1", data: "", commandEnd: { exitCode: 0 } });
    expect(data).toEqual([{ sessionId: "pty-1", data: "motd" }, { sessionId: "pty-1", data: "hi", command: true }, { sessionId: "pty-1", data: "", commandEnd: { exitCode: 0 } }]);
    heard.PTY_EXIT!({ type: "PTY_EXIT", sessionId: "pty-1", requestId: "r", exitCode: null, signal: null, reason: "not-found" });
    expect(exits).toEqual([]);
  });
});
