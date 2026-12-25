// What the real Claude Code, Codex and OpenCode leave running, told by a scripted model on this machine, with made-up
// logins only. Run on macOS and Linux with `ZEROS_TEST_LEFT_RUNNING=1`. It installs OpenCode into a throwaway home unless
// ZEROS_TEST_OPENCODE_BINARY names the pinned one. ZEROS_TEST_OUT names a file for what ran at each step.
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { readProcesses } from "../../agents/adapters/shared/processes";
import type { HostSessionProvider } from "../agent-sessions";
import { loginHome, readIfThere } from "./git-login-fixture";
import { agent, model } from "./scripted-agents";

const mac = process.platform === "darwin", enabled = process.env.ZEROS_TEST_LEFT_RUNNING === "1" && process.platform !== "win32";
/** On a Mac nothing can say any more whose these were, once Node is gone: Apple's `sleep` hides its variables, and Node kept its files from it. */
const UNKNOWN = "a child on its own, its Node gone", APART = "Node's child in a group of its own";

describe.runIf(enabled)("what a real agent leaves running", () => {
  it.each<[string, HostSessionProvider]>([["opencode", "opencode"], ["claude", "claude"], ["claude in its sandbox", "claude"], ["codex", "codex"]])("%s: goes on when its session ends, and ends once its person's access does", async (name, provider) => {
    const at = await loginHome(), node = process.execPath, ids = new Map<string, number>();
    onTestFinished(() => { for (const id of ids.values()) try { process.kill(id, "SIGKILL"); } catch { /* It ended. */ } });
    const write = (name: string, text: string) => { const file = join(at.checkout, name); writeFileSync(file, text); return file; };
    write("server.cjs", `const { spawn } = require("node:child_process"), say = (name, id) => require("node:fs").appendFileSync(process.argv[2], name + "=" + id + "\\n");
      say("Node", process.pid); say("Node's child", spawn("/bin/sleep", ["900"], { stdio: "ignore" }).pid);
      say(${JSON.stringify(APART)}, spawn("/bin/sleep", ["900"], { stdio: "ignore", detached: true, env: {} }).pid);
      setInterval(() => {}, 1000);`);
    write("apart.cjs", `const child = require("node:child_process").spawn("/bin/sleep", ["900"], { stdio: "ignore", detached: true });
      child.unref(); require("node:fs").appendFileSync(process.argv[2], ${JSON.stringify(UNKNOWN)} + "=" + child.pid + "\\n");`);
    const leave = (said: string) => write(`${said}.sh`, `
nohup /bin/sleep 900 >/dev/null 2>&1 & echo "nohup=$!" >> ${said}
/usr/bin/env -i /bin/sleep 900 >/dev/null 2>&1 & echo "env -i=$!" >> ${said}
${mac ? "" : `setsid /bin/sleep 900 >/dev/null 2>&1 & echo "setsid=$!" >> ${said}`}
"${node}" server.cjs ${said} >/dev/null 2>&1 &
"${node}" apart.cjs ${said} >/dev/null 2>&1
/bin/sleep 1; echo "ran=0" >> ${said}
`);
    const next: string[] = [], { sessions, events } = await agent(provider, at, await model(() => next.shift(), [], undefined, !name.includes("sandbox")), undefined);
    let may = true, turns = 0;
    /** One turn in a chat of its own, and what its command started. */
    const chat = async (said: string, authorize: () => boolean) => {
      const chatId = randomUUID();
      next.push(`cd ${at.checkout} && sh ${leave(said)}`);
      expect(sessions.start({ ...events.turn("Go."), chatId, authorize })).toBe(true);
      await events.done(++turns);
      const lines = readIfThere(join(at.checkout, said)).trim().split("\n");
      expect(lines, `The command never ran: ${events.seen.flatMap(event => event.kind === "text" ? [event.text] : []).join("").slice(0, 500)}`).toContain("ran=0");
      const started = lines.filter(line => line !== "ran=0").map(line => { const [name, id] = line.split("=") as [string, string]; return [name, Number(id)] as const; });
      for (const [name, id] of started) ids.set(`${said} ${name}`, id);
      return { chatId, async running() { const processes = await readProcesses(); return started.filter(([, id]) => processes.has(id)).map(([name]) => name); } };
    };
    const mine = await chat("mine.txt", () => may), other = await chat("other.txt", () => true);
    const note = async (when: string) => {
      const row = { mine: await mine.running(), other: await other.running() };
      if (process.env.ZEROS_TEST_OUT) appendFileSync(process.env.ZEROS_TEST_OUT, `${name}, ${when}:\n  this chat's: ${row.mine.join(", ") || "nothing"}\n  another chat's: ${row.other.join(", ") || "nothing"}\n`);
      return row;
    };
    await new Promise(done => setTimeout(done, 1_000));
    const before = await note("after the turns");
    const known = (names: string[]) => names.filter(name => !mac || name !== UNKNOWN && (name !== APART || before.mine.includes("Node")));
    // As after 15 minutes without a turn.
    const { chatId } = mine, session = sessions["sessions"].get(chatId)!;
    await sessions["letGo"](sessions["gateway"]!, chatId, session);
    expect(await note("after this chat's session ended")).toEqual(before);
    may = false;
    sessions.recheck();
    await vi.waitFor(async () => expect(known(await mine.running())).toEqual([]), 10_000);
    expect((await note("after this chat's person lost access")).other).toEqual(before.other);
    await sessions.stop();
    expect(known((await note("after the host stopped")).other)).toEqual([]);
  }, 300_000);
});
