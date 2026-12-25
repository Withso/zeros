import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { expect, it, vi } from "vitest";
import { rewindRemoteChat, rewindRequest } from "../remote-rewinds";
import { RemoteRefusedError } from "../remote-unavailable";

const PREFIX = "host:ws:3:chat:", REWIND = "77777777-7777-4777-8777-777777777777", TURN = "55555555-5555-4555-8555-000000000001";
const at = (seq: number, role = "user") => ({ id: `${PREFIX}${seq}`, kind: "text", role, text: `${seq}`, createdAt: seq }) as AgentMessage;
const SHOWN = [at(1), at(2, "agent"), at(4), at(5, "agent"), at(5, "system"), at(7), at(8, "agent")];

function chat(answers: unknown[], shown = SHOWN) {
  let running = false;
  const calls: string[] = [];
  const there = {
    prefix: PREFIX, shown, running: () => running,
    stop: async () => { calls.push("stop"); },
    send: vi.fn(async (operation: string) => {
      calls.push(operation);
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer;
    }),
  };
  const wait = async (ms: number) => { calls.push(`wait ${ms}`); if (calls.filter(call => call.startsWith("wait")).length === 3) running = false; };
  return { there, calls, wait, run: () => { running = true; } };
}

it("names the message to go back to and the newest one that is shown, by its computer's numbers", () => {
  expect(rewindRequest(PREFIX, SHOWN, `${PREFIX}4`)).toEqual({ from: 4, lastPrompt: 7 });
  expect(rewindRequest(PREFIX, SHOWN, `${PREFIX}7`)).toEqual({ from: 7, lastPrompt: 7 });
  // Of another chat, not there yet, and one that only this Mac knows.
  for (const id of ["host:ws:3:other:4", `${PREFIX}9`, `${PREFIX}0`, `${PREFIX}4x`, "queued-1"]) expect(rewindRequest(PREFIX, SHOWN, id)).toBeNull();
  expect(rewindRequest(PREFIX, [...SHOWN, { ...at(9), id: "queued-1" } as AgentMessage], `${PREFIX}4`)).toBeNull();
});

it("goes back, and answers with the number that undoes it", async () => {
  const { there, calls, wait } = chat([{ state: "rewound", rewindId: REWIND, from: 4, to: 8 }]);
  expect(await rewindRemoteChat(there, `${PREFIX}4`, false, wait)).toBe(REWIND);
  expect([calls, there.send.mock.calls]).toEqual([["chats.rewind"], [["chats.rewind", { from: 4, lastPrompt: 7 }]]]);
});

it("sends other words in the place of a message, which nothing undoes", async () => {
  for (const answer of [{ state: "started", turnId: TURN }, { state: "queued", ahead: 0 }]) {
    const { there, calls, wait } = chat([answer]);
    expect(await rewindRemoteChat(there, `${PREFIX}4`, true, wait)).toBeNull();
    expect(calls).toEqual(["AGENT_PROMPT"]);
  }
});

it("stops the agent once and waits for its end, and asks again where the computer hasn't seen that end yet", async () => {
  const { there, calls, wait, run } = chat([{ state: "working" }, { state: "rewound", rewindId: REWIND, from: 4, to: 8 }]);
  run();
  expect(await rewindRemoteChat(there, `${PREFIX}4`, false, wait)).toBe(REWIND);
  expect(calls).toEqual(["stop", "wait 150", "wait 150", "wait 150", "chats.rewind", "wait 150", "chats.rewind"]);
});

it("stops again for a turn that somebody else began meanwhile", async () => {
  const { there, calls } = chat([{ state: "working" }, { state: "rewound", rewindId: REWIND, from: 4, to: 8 }]);
  // Their own turn until the first stop, and the other person's until the second.
  const over = [true, true, false, false, true, true, false, false], stops = () => calls.filter(call => call === "stop").length;
  await rewindRemoteChat({ ...there, running: () => over.shift() ?? false }, `${PREFIX}4`, false, async () => {});
  expect([calls, stops()]).toEqual([["stop", "chats.rewind", "stop", "chats.rewind"], 2]);
});

it("says why nothing changed", async () => {
  const says = async (answer: unknown, message = `${PREFIX}4`) => { const { there, wait } = chat([answer]); return rewindRemoteChat(there, message, false, wait).then(() => null, (error: Error) => error.message); };
  expect(await says({ state: "gone" })).toMatch(/written in this chat meanwhile/);
  expect(await says(null, "queued-1")).toMatch(/written in this chat meanwhile/);
  expect(await says(new RemoteRefusedError("turn-not-owned"))).toMatch(/Only the workspace’s owner/);
  expect(await says({ state: "surprise" })).toBeTruthy();
  const { there, calls, wait } = chat(Array.from({ length: 200 }, () => ({ state: "working" })));
  await expect(rewindRemoteChat(there, `${PREFIX}4`, false, wait)).rejects.toThrow(/still working/);
  expect(calls.filter(call => call === "chats.rewind").length).toBeLessThan(110);
});
