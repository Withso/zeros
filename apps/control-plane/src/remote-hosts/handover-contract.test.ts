import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import * as mirror from "./handover-contract.js";

type Module = Record<string, unknown>;
let document: Module, server: Module, over: Module;
beforeAll(async () => {
  const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../packages/protocol/src/", import.meta.url);
  [document, server, over] = await Promise.all(["agent-handover.ts", "agent-handover-server.ts", "agent-handover-result.ts"].map(file => import(new URL(file, root).href) as Promise<Module>)) as [Module, Module, Module];
});

const computerId = randomUUID(), workspaceId = randomUUID(), challenge = "A".repeat(43);
const handover = (): mirror.AgentHandover => ({
  version: 1, handoverId: randomUUID(), sentBy: "agent", startedBy: { accountId: randomUUID(), name: "Priya", chat: { at: "cloud", workspaceId, chatId: "lead" } },
  from: { chat: { at: "cloud", workspaceId, chatId: "chat" }, title: "Benchmarks", depth: 1, mode: "full" }, handOns: 2, personAt: 1_800_000_000_000,
  to: { kind: "new-chat", at: { at: "computer", computerId }, projectId: "repository", workspace: { kind: "new", name: null, baseBranch: "main" },
    provider: "codex", model: null, effort: "high", name: "Zürich 🚀", mode: "ask" },
  text: "Run \"it\"\n  — then say so ✅",
});

describe("the handover contract", () => {
  it("has the same names, limits and fields as the computer's", () => {
    // Only a computer cuts a result and names its repositories.
    const theirs: Module = Object.fromEntries(Object.entries(server).filter(([name]) => !["agentHandoverResult", "agentHandoverRepositories"].includes(name)));
    for (const name of ["AGENT_HANDOVER_CONTEXT", "AgentChatPlaceSchema", "AgentHandoverSchema", "agentHandoverMessage", "AGENT_HANDOVER_REFUSALS", "agentModelMissing", "agentEffortMissing", "agentModelThere"]) theirs[name] = document[name];
    for (const name of ["AGENT_HANDOVER_OVER_ACTION", "AGENT_HANDOVER_OVER_LABEL", "agentHandoverOver"]) theirs[name] = over[name];
    expect(Object.keys(mirror).sort()).toEqual(Object.keys(theirs).sort());
    for (const [name, value] of Object.entries(mirror)) {
      if (typeof value === "function") expect(typeof theirs[name]).toBe("function");
      else if (value instanceof z.ZodType) expect([name, z.toJSONSchema(value)]).toEqual([name, z.toJSONSchema(theirs[name] as z.ZodType)]);
      else expect([name, value]).toEqual([name, theirs[name]]);
    }
  });

  it("says that work is over in words that the window reads", () => {
    const work = [{ sessionId: `remote:${computerId}:ws:there`, ended: "completed" as const }, { sessionId: `remote:${computerId}:ws:a%3Ab`, ended: "failed" as const }];
    expect((over.readAgentHandoverOver as (text: string) => unknown)(mirror.agentHandoverOver(work))).toEqual(work);
    expect(mirror.agentHandoverOver(work)).toBe((over.agentHandoverOver as typeof mirror.agentHandoverOver)(work));
  });

  it("builds the bytes that an app signs, and reads its signature, as the computer does", () => {
    const work = handover(), { publicKey, privateKey } = generateKeyPairSync("ed25519"), said = { decision: "yes" as const, challenge, signedAt: work.personAt };
    const bytes = (module: Module) => (module.agentHandoverAnswerMessage as typeof mirror.agentHandoverAnswerMessage)(said, work);
    expect(Buffer.from(mirror.agentHandoverMessage(work))).toEqual(Buffer.from((document.agentHandoverMessage as typeof mirror.agentHandoverMessage)(work)));
    expect(Buffer.from(bytes(mirror))).toEqual(Buffer.from(bytes(server)));
    const answer = { ...said, deviceKey: publicKey.export({ format: "jwk" }).x as string, signature: sign(null, bytes(server), privateKey).toString("base64url") };
    for (const { agentHandoverAnswerSigned } of [mirror, server as typeof mirror]) {
      expect(agentHandoverAnswerSigned(answer, work)).toBe(true);
      expect(agentHandoverAnswerSigned(answer, { ...work, text: `${work.text} ` })).toBe(false);
      expect(agentHandoverAnswerSigned({ ...answer, decision: "no" }, work)).toBe(false);
    }
  });

  it("says which models and efforts there are in the words of a computer", () => {
    const many = Array.from({ length: 128 }, (_, at) => `${at}-`.padEnd(60, "x"));
    for (const [model, has] of [["haiku", ["claude-haiku-5-5"]], ["y".repeat(256), many], ["", many.slice(0, 20)]] as const) {
      const [ours, theirs] = [mirror, document as typeof mirror].map(module => module.agentModelMissing("Claude", "in Cloud", model, has));
      expect(ours).toBe(theirs);
    }
    for (const [model, effort, has] of [["claude-haiku-5-5", "highest", ["low", "high"]], ["y".repeat(256), "z".repeat(32), many], ["claude-haiku-4-5", "high", []], [null, "high", []]] as const) {
      const [ours, theirs] = [mirror, document as typeof mirror].map(module => module.agentEffortMissing("Claude", "in Cloud", model, effort, has));
      expect(ours).toBe(theirs);
    }
  });

  it.each<[string, boolean, (value: any) => void]>([
    ["as it is", true, () => {}],
    ["a chat that is there", true, value => { value.to = { kind: "chat", chat: { at: "computer", computerId, workspaceId: "ws", chatId: "chat" } }; }],
    ["a mode looser than the sender's", false, value => { value.from.mode = "plan"; }],
    ["a field that nobody knows", false, value => { value.to.path = "/home"; }],
    ["a title that hides characters", false, value => { value.from.title = "a\u202Eb"; }],
    ["no text", false, value => { value.text = " \n"; }],
    ["an unknown agent", false, value => { value.to.provider = "other"; }],
    ["a person's own message", false, value => { value.sentBy = "person"; }],
  ])("agrees with the computer about %s", (_, valid, change) => {
    const value = structuredClone(handover());
    change(value);
    for (const module of [mirror, document as typeof mirror]) expect(module.AgentHandoverSchema.safeParse(value).success).toBe(valid);
  });

  it.each<[string, boolean, Record<string, unknown>]>([
    ["asking", true, {}],
    ["asking without its number", false, { challenge: null }],
    ["running", true, { state: "running", challenge: null, chat: { workspaceId: "ws", chatId: "chat" } }],
    ["running nowhere", false, { state: "running", challenge: null }],
    ["refused without a reason", false, { state: "refused", challenge: null }],
    ["refused for want of an answer", false, { state: "refused", challenge: null, reason: "unanswered" }],
    ...["no-access", "unanswered", "busy"].map((reason): [string, boolean, Record<string, unknown>] => [`failed with ${reason}`, reason !== "busy", { state: "failed", challenge: null, chat: { workspaceId: "ws", chatId: "chat" }, reason }]),
    ["a result before the end", false, { result: { text: "Done", cut: false } }],
    ["waiting, which is the server's own", false, { state: "waiting", challenge: null }],
    ["stopped by a stop", true, { state: "stopped", challenge: null, stop: "ended" }],
  ])("agrees with the computer about a report: %s", (_, valid, change) => {
    const report = { kind: "handover", handoverId: randomUUID(), counter: 1, state: "asking", challenge, refusedAnswer: null, reason: null, chat: null, result: null, stop: null, ...change };
    for (const module of [mirror, server as typeof mirror]) expect(module.AgentHandoverReportSchema.safeParse(report).success).toBe(valid);
  });
});
