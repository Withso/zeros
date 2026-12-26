import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stripEngineAuthorityEnv } from "../../agents/adapters/shared/config-isolation";
import type { AgentHandoverDraft } from "../../../../shared/agent-handover";
import { HandoverLine } from "../handover-line";

const draft = {} as AgentHandoverDraft, at = { hostId: randomUUID(), workspaceId: randomUUID(), chatId: randomUUID() };
function line(...limits: number[]) {
  const lines: Record<string, unknown>[] = [], pipe = new HandoverLine(text => { lines.push(JSON.parse(text)); }, ...limits);
  const answer = (data: object) => pipe.accept({ type: "host.handover.response", requestId: lines.at(-1)!.requestId, ...data });
  return { pipe, lines, answer };
}
afterEach(() => vi.useRealTimers());

describe("the engine's line to the app for handed over work", () => {
  it("matches each answer to its question, and takes only an answer it can read", async () => {
    const { pipe, lines, answer } = line();
    const first = pipe.computers(), second = pipe.send(draft, true);
    expect(lines.map(({ type, action, agreed }) => [type, action, agreed])).toEqual([["handover.request", "computers", undefined], ["handover.request", "send", true]]);
    answer({ data: { state: "ask", computer: "Server", repository: "web" } });
    pipe.accept({ type: "host.handover.response", requestId: lines[0]!.requestId, data: [] });
    expect([await first, await second]).toEqual([[], { state: "ask", computer: "Server", repository: "web" }]);
    const odd = pipe.read(at, true); answer({ data: { state: "idle", secret: "x" } });
    await expect(odd).rejects.toThrow("can't be read");
    const refused = pipe.computers(); answer({ refused: "Sign in to Zeros to hand work to another computer." });
    await expect(refused).rejects.toThrow("Sign in to Zeros");
    expect(pipe.accept({ type: "host.mcp.response" })).toBe(false);
  });

  it("knows of other computers only while the app says so", () => {
    const { pipe } = line();
    expect(pipe.available()).toBe(false);
    pipe.accept({ type: "host.handover.computers", any: true }); expect(pipe.available()).toBe(true);
    pipe.reset(); expect(pipe.available()).toBe(false);
  });

  it("lets chats go on by themselves only while the app says so", () => {
    const { pipe } = line(), told = (more: object) => { pipe.accept({ type: "host.handover.computers", any: true, ...more }); return pipe.resultsCome(); };
    expect([pipe.resultsCome(), told({}), told({ results: true }), told({ results: false }), told({ results: true })]).toEqual([false, false, true, false, true]);
    pipe.reset(); expect(pipe.resultsCome()).toBe(false);
  });

  it("asks the app whether a chat may go on now", async () => {
    const { pipe, lines, answer } = line(), asked = pipe.mayGoOn();
    expect(lines.at(-1)).toMatchObject({ type: "handover.request", action: "results" });
    answer({ data: false }); expect(await asked).toBe(false);
  });

  it("hands on what the app hears of other places, and nothing it can't read", () => {
    const { pipe } = line(), heard: unknown[] = [];
    const say = (message: object) => pipe.accept(message);
    expect(say({ type: "host.handover.ended", sessionId: "remote:a" })).toBe(true);
    pipe.hears = { ended: sessionId => { heard.push(["ended", sessionId]); }, back: hostId => { heard.push(["back", hostId]); }, off: () => { heard.push(["off"]); } };
    say({ type: "host.handover.computers", any: true, results: false }); say({ type: "host.handover.computers", any: false, results: true });
    expect(heard.splice(0)).toEqual([["off"], ["off"]]);
    say({ type: "host.handover.computers", any: true, results: true }); say({ type: "host.handover.ended", sessionId: "remote:a" }); say({ type: "host.handover.back", hostId: "a" });
    for (const odd of [{ type: "host.handover.ended" }, { type: "host.handover.ended", sessionId: 5 }, { type: "host.handover.back", hostId: null }]) expect(say(odd)).toBe(true);
    expect(heard).toEqual([["back", null], ["ended", "remote:a"], ["back", "a"]]);
  });

  it("says that the app has to be open, and keeps nothing for later", async () => {
    const write = vi.fn(() => { throw new Error("Desktop host is unavailable."); }), pipe = new HandoverLine(write);
    await expect(pipe.send(draft, false)).rejects.toThrow("Zeros has to be open on this Mac to hand work to another computer.");
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("never calls a yes failed that may have arrived", async () => {
    vi.useFakeTimers();
    const { pipe } = line(1_000, 2_000), sent = pipe.send(draft, true), read = pipe.read(at, true).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(2_000);
    expect([await sent, await read]).toEqual([{ state: "unknown" }, "The other computer didn't answer."]);
    // The agent's program gives up on its call, or the turn is stopped, while the yes is on its way.
    for (const agreed of [true, false]) {
      const stop = new AbortController(), given = pipe.send(draft, agreed, stop.signal).catch((error: Error) => error.message); stop.abort();
      expect(await given).toEqual(agreed ? { state: "unknown" } : "The turn that asked for this has ended.");
    }
    // Whoever only asks says so: nobody holds that question for a turn that is over.
    const gone = line(), stop = new AbortController(), question = gone.pipe.read({ ...at, hostId: "cloud" }, false, stop.signal, { known: "working" }).catch((error: Error) => error.message);
    stop.abort(); await question;
    expect(gone.lines).toEqual([expect.objectContaining({ action: "read", hostId: "cloud", known: "working" }), { type: "handover.cancel", requestId: gone.lines[0]!.requestId }]);
    const again = pipe.send(draft, true), list = pipe.computers().catch((error: Error) => error.message);
    pipe.reset();
    expect([await again, await list]).toEqual([{ state: "unknown" }, "Zeros has to be open on this Mac to hand work to another computer."]);
  });
});

/** An agent runs with the person's own rights, so nothing but the missing handle keeps it from this pipe. */
describe.skipIf(process.platform === "win32")("an agent and the pipe", () => {
  it("doesn't get its handle or its number, though the engine that starts it writes there", async () => {
    // As the app starts the engine, and the engine an agent: this process holds the pipe as 3.
    const engine = `
      const fs = require("fs"), { spawnSync } = require("child_process");
      fs.writeSync(Number(process.env.ZEROS_CONTROL_FD), "engine\\n");
      const shell = 'echo "number=[$ZEROS_CONTROL_FD]"; for n in 3 4 5 6 7 8 9; do (echo "agent $n" >&$n) 2>/dev/null; done; true';
      const { stdout } = spawnSync("/bin/sh", ["-c", shell], { env: JSON.parse(process.env.AGENT_ENV), stdio: ["ignore", "pipe", "ignore"] });
      process.stdout.write(stdout);`;
    const env = { PATH: process.env.PATH ?? "", ZEROS_CONTROL_FD: "3" };
    const child = spawn(process.execPath, ["-e", engine], { stdio: ["ignore", "pipe", "inherit", "pipe"], env: { ...env, AGENT_ENV: JSON.stringify(stripEngineAuthorityEnv(env)) } });
    let told = "", piped = "";
    child.stdout!.on("data", chunk => { told += chunk; }); (child.stdio[3] as NodeJS.ReadableStream).on("data", chunk => { piped += chunk; });
    await new Promise(resolve => child.on("close", resolve));
    expect(told).toBe("number=[]\n");
    expect(piped).toBe("engine\n");
  }, 20_000);
});
