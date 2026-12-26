import { afterEach, describe, expect, it, vi } from "vitest";
import { ZerosEngine } from "../zeros-engine";
import { TerminalMirror } from "../pty/mirror";
import { PtyService, type PtyHandle } from "../pty/service";
import type { EngineMessage } from "../types";
import type { TransportClient } from "../transport/types";

afterEach(() => vi.restoreAllMocks());

const client: TransportClient = { id: "desktop", kind: "local", send: vi.fn(), close: vi.fn() };

function setup() {
  const engine = new ZerosEngine({ root: "/tmp/zeros-v2-test-terminal-clear", port: 29921 });
  let emit!: (data: string) => void;
  const written: string[] = [];
  const shell: PtyHandle = {
    pid: 1, onSpawned: () => {}, onData: (listener) => { emit = listener; }, onExit: () => {},
    write: (data) => { written.push(data); }, resize: () => {}, kill: () => {},
  };
  const pty = new PtyService("/tmp", () => shell, (cols, rows) => new TerminalMirror(cols, rows));
  const state = engine as unknown as {
    pty: PtyService;
    broadcast(message: EngineMessage): void;
    dispatchMessage(message: unknown, client: TransportClient): Promise<void>;
  };
  state.pty = pty;
  const sent: EngineMessage[] = [];
  vi.spyOn(state, "broadcast").mockImplementation((message) => { sent.push(message); });
  pty.create({ sessionId: "pty-1", resolvedCwd: "/tmp", cols: 40, rows: 10 });
  const write = (fields: Record<string, unknown>) =>
    state.dispatchMessage({ type: "PTY_WRITE", source: "browser", id: "1", timestamp: 1, sessionId: "pty-1", ...fields }, client);
  return { pty, sent, written, write, emit: (data: string) => emit(data) };
}

describe("clearing a Local terminal", () => {
  it("clears what a reload replays and tells every view, without typing into the program", async () => {
    const { pty, sent, written, write, emit } = setup();
    emit("secret output\r\n$ git st");
    await write({ data: "", clear: true });
    emit("atus\r\nclean\r\n");
    expect(sent).toEqual([expect.objectContaining({ type: "PTY_DATA", sessionId: "pty-1", data: "", clear: true })]);
    expect(written).toEqual([]);
    const replay = (await pty.snapshot("pty-1"))!.data;
    expect(replay).toContain("$ git status");
    expect(replay).toContain("clean");
    expect(replay).not.toContain("secret");
  });

  it("types as before for a view that does not clear", async () => {
    const { sent, written, write } = setup();
    await write({ data: "ls\r", inputSource: "user" });
    expect(written).toEqual(["ls\r"]);
    expect(sent).toEqual([]);
  });

  it("still tells the views of a terminal whose shell has ended", async () => {
    const { sent, write } = setup();
    await write({ sessionId: "gone", data: "", clear: true });
    expect(sent).toEqual([expect.objectContaining({ sessionId: "gone", clear: true })]);
  });
});
