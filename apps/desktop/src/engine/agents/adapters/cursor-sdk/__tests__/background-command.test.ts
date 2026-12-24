import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cursorStandIn, type Turn } from "../../../../host/__tests__/cursor-stand-in";
import { resetLoginShellPathForTests } from "../../shared/login-shell-path";
import { HostExecutionBoundary } from "../../../containment/host-boundary";
import { AgentGateway } from "../../../gateway";

/** Local's real gateway, process boundary and Cursor SDK, against a server on this computer that plays the model. */
describe.skipIf(process.platform === "win32")("a background command of Cursor's in Local, with its real SDK", () => {
  let root: string, checkout: string, gateway: AgentGateway;
  let server: Awaited<ReturnType<typeof cursorStandIn>>;
  let play: (turn: Turn, chat: string) => Promise<unknown>;

  beforeEach(async () => {
    // Not under /tmp, which Cursor keeps for itself.
    root = await realpath(await mkdtemp("/var/tmp/zeros-cursor-background-"));
    checkout = path.join(root, "checkout");
    await Promise.all(["home", "checkout"].map(name => mkdir(path.join(root, name))));
    server = await cursorStandIn(async turn => {
      await play(turn, turn.text.split("\n").at(-1)!);
      turn.say("done");
    });
    for (const [name, value] of Object.entries({ SHELL: "/bin/sh", HOME: path.join(root, "home"), ZEROS_USER_SETTINGS_DIR: path.join(root, "settings"), ZEROS_DATA_DIR: path.join(root, "data"),
      NO_PROXY: "127.0.0.1", CURSOR_BACKEND_URL: server.url, CURSOR_API_KEY: "key_synthetic-test-only" })) vi.stubEnv(name, value);
    gateway = new AgentGateway({ projectRoot: checkout, executionBoundary: new HostExecutionBoundary({ projectRoot: checkout }), events: {
      onSessionUpdate: () => {}, onPermissionRequest: () => {}, onQuestionRequest: () => {}, onAgentStderr: () => {}, onAgentExit: () => {},
    } });
  });
  afterEach(async () => {
    await gateway.dispose();
    for (const chat of ["one", "two", "three"]) for (const pid of await pids(chat)) try { process.kill(pid, "SIGKILL"); } catch { /* It ended. */ }
    vi.unstubAllEnvs();
    resetLoginShellPathForTests();
    await server.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  /** The command's own shell, and the program it started. */
  const pids = async (chat: string) => (await readFile(path.join(root, chat), "utf8").catch(() => "")).split("\n").filter(Boolean).map(Number);
  const running = async (chat: string) => (await pids(chat)).map(pid => { try { process.kill(pid, 0); return true; } catch { return false; } });
  const started = (chat: string) => vi.waitFor(async () => expect(await running(chat)).toEqual([true, true]), { timeout: 10_000 });
  const gone = (chat: string) => vi.waitFor(async () => expect(await running(chat)).toEqual([false, false]), { timeout: 5_000 });

  it.each([
    // The model starts it in the background, or the SDK moves it there when its time is up.
    ["started there", (turn: Turn, command: string) => turn.exec("backgroundShell", { 1: command, 2: checkout, 4: { 1: false } }), 1],
    ["moved there", (turn: Turn, command: string) => turn.exec("shellStream", { 1: command, 2: checkout, 3: 500, 8: { 1: false }, 13: 2 }, 7), 7],
  ] as const)("%s, outlives its turn and Stop, and ends with its chat or the engine", async (_name, start, outcome) => {
    let stopHere = (): void => {};
    const waiting = () => new Promise<void>(resolve => { stopHere = resolve; });
    let reached = waiting();
    play = async (turn, word) => {
      const [chat, then] = word.split(" ") as [string, string | undefined];
      if (then !== "again") expect((await start(turn, `sleep 600 & printf '%s\\n' $$ $! > '${path.join(root, chat)}'; wait`)).outcome).toBe(outcome);
      if (!then) return;
      stopHere();
      await new Promise(() => {});
    };
    const chats = new Map<string, string>();
    const send = async (chat: string, then = "") => {
      if (!chats.has(chat)) {
        const { sessionId } = await gateway.newSession("cursor", { cwd: checkout });
        await gateway.setMode("cursor", sessionId, "agent");
        chats.set(chat, sessionId);
      }
      return gateway.prompt("cursor", chats.get(chat)!, [{ type: "text", text: then ? `${chat} ${then}` : chat }]);
    };
    const stopped = async (chat: string, then: string) => {
      reached = waiting();
      const turn = send(chat, then);
      await reached;
      await gateway.cancel("cursor", chats.get(chat)!);
      expect(await turn).toMatchObject({ stopReason: "cancelled" });
    };

    for (const chat of ["one", "two"]) {
      expect(await send(chat)).toMatchObject({ stopReason: "end_turn" });
      await started(chat);
    }
    await stopped("one", "again");
    await stopped("three", "stop");
    expect([await running("one"), await running("three")]).toEqual([[true, true], [true, true]]);

    await gateway.endSession("cursor", chats.get("one")!, { failClosed: true });
    await gone("one");
    expect(await running("two")).toEqual([true, true]);

    await gateway.dispose();
    await gone("two");
    await gone("three");
  }, 60_000);
});
