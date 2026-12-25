import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  AGENT_HANDOVER_REFUSALS, AgentHandoverSchema, RemoteAutomationSchema, agentChainId, agentHandoverEnded, agentEffortMissing, agentHandoverMessage, agentHandoverStartedBy, agentModelMissing, agentModelThere,
  decideAgentHandover, type AgentHandover, type AgentHandoverDestination, type RemoteAutomation,
} from "../agent-handover";
import { WorkspaceStartedBySchema } from "../workspace-delegation";
import { workspaceOperations } from "../workspace-tools";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [NUMBER, PERSON, MAC, SERVER, CLOUD] = [1, 2, 3, 4, 5].map(id) as [string, string, string, string, string];
const NOW = 1_800_000_000_000, MINUTE = 60_000;
const lead = { at: "computer", computerId: MAC, workspaceId: "ws", chatId: "lead" } as const;
const newChat = { kind: "new-chat", at: { at: "computer", computerId: SERVER }, projectId: "project", workspace: { kind: "existing", workspaceId: "there" },
  provider: "codex", model: null, effort: null, name: null, mode: "auto" } as const;
const there = { kind: "chat", chat: { at: "computer", computerId: SERVER, workspaceId: "there", chatId: "worker" } } as const;
const handover = (change: Partial<AgentHandover> = {}): AgentHandover => AgentHandoverSchema.parse({
  version: 1, handoverId: NUMBER, sentBy: "agent", startedBy: { accountId: PERSON, name: "Priya", chat: lead }, from: { chat: lead, title: "Benchmarks", depth: 0, mode: "auto" },
  handOns: 1, personAt: NOW - MINUTE / 2, to: newChat, text: "Run the benchmarks", ...change,
});
const destination = (change: Partial<AgentHandoverDestination> = {}): AgentHandoverDestination => ({
  place: { at: "computer", computerId: SERVER }, accountId: PERSON, now: NOW, project: { projectId: "project", revision: 4, runAgents: true, createWorkspace: true },
  administrator: null, setting: null, ownCloud: false, passedOn: false, carried: null, arrived: 0, chainWorking: 0, chat: null, ...change,
});
const chat = { mode: "auto", working: false, answers: false, stoppedByPerson: false } as const;
const always: RemoteAutomation = { agents: "always", cloud: false, computers: false, projects: [{ projectId: "project", revision: 4 }] };
const decide = (work: Partial<AgentHandover> = {}, here: Partial<AgentHandoverDestination> = {}) => {
  const answer = decideAgentHandover(handover(work), destination(here));
  return answer.decision === "no" ? answer.reason : answer.decision;
};

it("finds a place's own ID for a model named with or without the mark for a long context, and for nothing shorter", () => {
  const cloud = ["claude-opus-5-5[1m]", "claude-haiku-5-5"], both = ["m[1m]", "m"];
  expect(["claude-opus-5-5", "claude-opus-5-5[1m]", "claude-haiku-5-5[1M]", "claude-haiku-5-5"].map(id => agentModelThere(id, cloud))).toEqual([cloud[0], cloud[0], cloud[1], cloud[1]]);
  // Where a place has both, the one that was named.
  expect(["m", "m[1m]"].map(id => agentModelThere(id, both))).toEqual(["m", "m[1m]"]);
  expect(["opus", "claude-opus-5", "Claude-Haiku-5-5", "claude-opus-5-5[2m]", "[1m]", ""].map(id => agentModelThere(id, cloud))).toEqual(Array(6).fill(null));
});

it("names the models that a place has when it doesn't have the one that was named, within what an older app reads", () => {
  expect(agentModelMissing("Claude", "on mac-a", "haiku", ["claude-haiku-5-5", "claude-sonnet-5-6"]))
    .toBe('Claude on mac-a has no model "haiku". It has: claude-haiku-5-5, claude-sonnet-5-6. Without a model it takes its default.');
  const many = Array.from({ length: 21 }, (_, at) => `m${at}`);
  expect(agentModelMissing("OpenCode", "in Cloud", "x", many)).toContain("m18, m19 and more. Without");
  expect(agentModelMissing("OpenCode", "in Cloud", "x", many.slice(0, 20))).toContain("m18, m19. Without");
  const long = Array.from({ length: 128 }, (_, at) => `${at}-`.padEnd(200, "x")), said = agentModelMissing("OpenCode", "on mac-a", "y".repeat(256), long);
  expect(said.length).toBeLessThanOrEqual(900);
  expect([said.includes(long[2]!), said.includes(long[3]!), said.includes(" and more. "), said.includes("y".repeat(101))]).toEqual([true, false, true, false]);
});

it("names the efforts that a model has there when it doesn't have the one that was named", () => {
  expect(agentEffortMissing("Claude", "on mac-a", "claude-haiku-5-5", "max", ["low", "high"]))
    .toBe('"claude-haiku-5-5" on mac-a has no effort "max". It has: low, high. Without an effort it takes its default.');
  expect(agentEffortMissing("Claude", "on mac-a", "claude-haiku-5-5", "max", [])).toBe('"claude-haiku-5-5" on mac-a has no effort to choose. Leave it out, and it takes its default.');
  expect(agentEffortMissing("Claude", "on mac-a", null, "max", [])).toBe("Claude on mac-a takes an effort only for a model that is named with it. Name the model too, or leave the effort out.");
  const long = Array.from({ length: 16 }, (_, at) => `${at}-`.padEnd(200, "x")), said = agentEffortMissing("OpenCode", "on mac-a", "y".repeat(256), "z".repeat(32), long);
  expect(said.length).toBeLessThanOrEqual(900);
  expect([said.includes(long[0]!), said.includes(long[15]!), said.includes(" and more. "), said.includes("y".repeat(101))]).toEqual([true, false, true, false]);
});

describe("a handover between agents", () => {
  it("refuses a field it doesn't know, at every level, and any other version", () => {
    const whole = handover();
    expect(AgentHandoverSchema.safeParse(whole).success).toBe(true);
    for (const changed of [{ ...whole, urgent: true }, { ...whole, version: 2 }, { ...whole, sentBy: "person" }, { ...whole, from: { ...whole.from, urgent: true } },
      { ...whole, to: { ...whole.to, urgent: true } }, { ...whole, startedBy: { ...whole.startedBy, urgent: true } },
      { ...whole, startedBy: { ...whole.startedBy, chat: { ...lead, urgent: true } } }]) expect(AgentHandoverSchema.safeParse(changed).success).toBe(false);
    for (const name of Object.keys(whole)) expect(AgentHandoverSchema.safeParse({ ...whole, [name]: undefined }).success, name).toBe(false);
  });

  it("never gives a new chat a looser mode than the sender's, and bounds what it carries", () => {
    const fits = (change: object) => AgentHandoverSchema.safeParse({ ...handover(), ...change }).success;
    for (const [mode, allowed] of [["plan", true], ["ask", true], ["auto", true], ["full", false]] as const) expect(fits({ to: { ...newChat, mode } }), mode).toBe(allowed);
    for (const change of [{ text: " \n" }, { text: "x".repeat(16_385) }, { handOns: 0 }, { from: { ...handover().from, depth: 4 } }, { from: { ...handover().from, title: "a\u202eb" } }])
      expect(fits(change)).toBe(false);
  });

  it("carries everything an agent can say about a new chat and a new workspace", () => {
    const said = (operation: "session.create" | "workspace.create") => Object.keys((workspaceOperations[operation].input as z.ZodObject).shape);
    // Where it goes to and what it says are the document's own: `to` and `text`.
    const chatFields = said("session.create").filter(field => !["workspaceId", "agent", "text"].includes(field)), workspaceFields = said("workspace.create").filter(field => field !== "repository");
    expect([chatFields.sort(), workspaceFields.sort()]).toEqual([["effort", "model", "name"], ["baseBranch", "name"]]);
    const to = { ...newChat, model: "gpt", effort: "low", name: "Checks", workspace: { kind: "new" as const, name: "Speed", baseBranch: "feature-x" } };
    expect(handover({ to }).to).toEqual(to);
    for (const field of ["model", "effort", "name", "workspace"]) expect(AgentHandoverSchema.safeParse({ ...handover(), to: { ...to, [field]: undefined } }).success, field).toBe(false);
  });

  it("gives equal documents the same bytes, and different ones others", () => {
    const text = (work: AgentHandover) => new TextDecoder().decode(agentHandoverMessage(work)), one = handover();
    expect(text(Object.fromEntries(Object.entries(one).reverse()) as AgentHandover)).toBe(text(one));
    expect(text(one).startsWith("zeros.agent.handover.v1\0{")).toBe(true);
    expect(text(handover({ text: "Run them twice" }))).not.toBe(text(one));
  });

  it("names the chain the same way wherever it goes on", () => {
    expect(agentHandoverStartedBy(handover({ from: { ...handover().from, chat: { at: "cloud", workspaceId: CLOUD, chatId: "middle" }, depth: 1 } })))
      .toEqual(WorkspaceStartedBySchema.parse({ accountId: PERSON, name: "Priya", chainId: `computer/${MAC}/ws/lead` }));
    expect(agentChainId({ at: "cloud", workspaceId: CLOUD, chatId: "lead" })).toBe(`cloud/${CLOUD}/lead`);
    const from = (workspaceId: string, chatId: string) => ({ ...handover(), startedBy: { ...handover().startedBy, chat: { ...lead, workspaceId, chatId } } });
    // The longest that fit still give a name the rules take. With a slash inside, two places could share one.
    expect(WorkspaceStartedBySchema.safeParse(agentHandoverStartedBy(AgentHandoverSchema.parse(from("w".repeat(100), "c".repeat(100))))).success).toBe(true);
    for (const [workspaceId, chatId] of [["a/b", "c"], ["a", "b/c"], ["w".repeat(101), "c"], ["a", "c".repeat(101)]] as const)
      expect(AgentHandoverSchema.safeParse(from(workspaceId, chatId)).success).toBe(false);
  });
});

describe("the decision about a handover", () => {
  it("asks each time until the person chooses otherwise", () => {
    expect([decide(), decide({}, { setting: { agents: "ask" } }), decide({}, { setting: { agents: "disabled" } }), decide({}, { setting: always })]).toEqual(["ask", "ask", "disabled", "yes"]);
  });

  it("lets an administrator's rule only forbid: a list that says yes changes nothing", () => {
    for (const setting of [null, { agents: "ask" }, { agents: "disabled" }, always] as const) {
      expect(decide({}, { setting, administrator: "allowed" })).toBe(decide({}, { setting }));
      expect(decide({}, { setting, administrator: "disabled" })).toBe("administrator");
    }
  });

  it("takes Always for the projects chosen, as they were when chosen, and never for Full access", () => {
    const setting = always, project = destination().project;
    expect(decide({ to: { ...newChat, projectId: "other" } }, { setting, project: { ...project, projectId: "other" } })).toBe("ask");
    expect(decide({}, { setting, project: { ...project, revision: 5 } })).toBe("ask");
    expect(decide({}, { setting: { ...always, projects: [{ projectId: "project", revision: null }] }, project: { ...project, revision: null } })).toBe("yes");
    expect(decide({ from: { ...handover().from, mode: "full" }, to: { ...newChat, mode: "full" } }, { setting })).toBe("ask");
    // A chat that is there already keeps its own mode.
    expect(decide({ to: there }, { setting, chat })).toBe("yes");
    expect(decide({ to: there, from: { ...handover().from, mode: "full" } }, { setting, chat: { ...chat, mode: "full" } })).toBe("ask");
    expect(decide({ to: there, from: { ...handover().from, mode: "plan" } }, { setting, chat })).toBe("ask");
    expect(RemoteAutomationSchema.safeParse({ ...always, projects: [] }).success).toBe(false);
  });

  it("asks for what only Zeros' server passed on, also under Always, until the person lets that in too", () => {
    const cloud = { ...handover().from, chat: { at: "cloud" as const, workspaceId: CLOUD, chatId: "lead" } }, open = { ...always, cloud: true };
    // What it says of its sender changes nothing: a server that lies would name a computer.
    for (const from of [cloud, handover().from]) for (const to of [newChat, there]) {
      const ask = (setting: RemoteAutomation | null, passedOn = true) => decide({ from, to }, { setting, passedOn, chat: to === there ? chat : null });
      expect([ask(null), ask({ agents: "ask" }), ask(always), ask(open), ask(always, false), ask({ agents: "disabled" })]).toEqual(["ask", "ask", "ask", "yes", "yes", "disabled"]);
    }
    // It opens nothing else: the projects chosen, never Full access, and each bound as before.
    const project = destination().project, here = { setting: open, passedOn: true };
    expect(decide({}, { ...here, project: { ...project, revision: 5 } })).toBe("ask");
    expect(decide({ from: { ...cloud, mode: "full" }, to: { ...newChat, mode: "full" } }, here)).toBe("ask");
    expect([decide({}, { ...here, administrator: "disabled" }), decide({}, { ...here, arrived: 300 }), decide({}, { ...here, chainWorking: 8 })]).toEqual(["administrator", "too-many", "busy"]);
    for (const missing of ["cloud", "computers"]) expect(RemoteAutomationSchema.safeParse({ ...always, [missing]: undefined }).success, missing).toBe(false);
  });

  it("asks for what an app only carried for another computer, until the person lets their own computers in, and always for an organization's", () => {
    const open = { ...always, computers: true }, ask = (setting: RemoteAutomation | null, own: boolean, to: AgentHandover["to"] = newChat) => decide({ to }, { setting, carried: { own }, chat: to === there ? chat : null });
    for (const to of [newChat, there]) {
      expect([ask(null, true, to), ask({ agents: "ask" }, true, to), ask(always, true, to), ask({ ...always, cloud: true }, true, to), ask(open, true, to)]).toEqual(["ask", "ask", "ask", "ask", "yes"]);
      expect([ask(open, false, to), ask({ agents: "disabled" }, false, to)]).toEqual(["ask", "disabled"]);
    }
    // It opens nothing else, and never what came from Cloud.
    const here = { setting: open, carried: { own: true } }, project = destination().project;
    expect([decide({}, { ...here, project: { ...project, revision: 5 } }), decide({ from: { ...handover().from, mode: "full" }, to: { ...newChat, mode: "full" } }, here), decide({}, { ...here, carried: null, passedOn: true })]).toEqual(["ask", "ask", "ask"]);
    expect([decide({}, { ...here, administrator: "disabled" }), decide({}, { ...here, arrived: 300 })]).toEqual(["administrator", "too-many"]);
    expect(decide({}, { setting: always })).toBe("yes");
  });

  it("needs the person's right to run agents there, whatever they chose", () => {
    const project = destination().project;
    expect(decide({}, { setting: always, project: { ...project, runAgents: false } })).toBe("no-access");
    expect(decide({ to: { ...newChat, workspace: { kind: "new", name: null, baseBranch: null } } }, { setting: always, project: { ...project, createWorkspace: false } })).toBe("no-access");
    expect(decide({}, { setting: always, project: { ...project, createWorkspace: false } })).toBe("yes");
    expect(decide({}, { setting: always, accountId: id(9) })).toBe("other-person");
  });

  it("refuses work for another place", () => {
    for (const here of [{ place: { at: "computer", computerId: MAC } }, { place: { at: "cloud" } }, { project: { ...destination().project, projectId: "other" } }] as const)
      expect(decide({}, { setting: always, ...here })).toBe("elsewhere");
    expect(decide({ to: there }, { setting: always })).toBe("no-chat");
  });

  it("doesn't ask between a person's own Cloud workspaces, and does from any computer", () => {
    const to = { ...newChat, at: { at: "cloud" as const } }, from = { ...handover().from, chat: { at: "cloud" as const, workspaceId: CLOUD, chatId: "lead" } }, place = { at: "cloud" as const };
    for (const setting of [null, { agents: "disabled" }] as const) expect(decide({ to, from }, { place, setting, ownCloud: true })).toBe("yes");
    expect(decide({ to, from }, { place, ownCloud: false })).toBe("ask");
    expect(decide({ to }, { place, ownCloud: true })).toBe("ask");
    expect(decide({ to, from }, { place, ownCloud: true, chainWorking: 8 })).toBe("busy");
  });

  it("ends a chain that is too deep, too long without a person or too wide, also under Always", () => {
    const setting = always, deep = { from: { ...handover().from, depth: 3 } };
    expect([decide({ from: { ...handover().from, depth: 2 } }, { setting }), decide(deep, { setting })]).toEqual(["yes", "too-deep"]);
    expect(decide({ ...deep, to: there }, { setting, chat })).toBe("yes");
    expect([decide({ handOns: 20 }, { setting }), decide({ handOns: 21 }, { setting })]).toEqual(["yes", "without-person"]);
    const later = { handOns: 35, personAt: NOW - 15 * MINUTE };
    expect([decide(later, { setting }), decide({ ...later, handOns: 36 }, { setting })]).toEqual(["yes", "without-person"]);
    // A clock that runs ahead gives no more, and no less.
    expect([decide({ handOns: 20, personAt: NOW + 60 * MINUTE }, { setting }), decide({ handOns: 501, personAt: 0 }, { setting })]).toEqual(["yes", "without-person"]);
    expect([decide({}, { setting, chainWorking: 7 }), decide({}, { setting, chainWorking: 8 }), decide({ to: there }, { setting, chainWorking: 8, chat })]).toEqual(["yes", "busy", "busy"]);
    for (const heard of [{ working: true }, { answers: true }]) expect(decide({ to: there }, { setting, chainWorking: 8, chat: { ...chat, ...heard } })).toBe("yes");
  });

  it("ends it by its own count when the sending place says each time that a person has just written", () => {
    const honest = { handOns: 1, personAt: NOW };
    expect([decide(honest, { setting: always, arrived: 299 }), decide(honest, { setting: always, arrived: 300 })]).toEqual(["yes", "too-many"]);
    expect(decide({ to: there }, { setting: always, arrived: 300, chat: { ...chat, working: true } })).toBe("too-many");
  });

  it("leaves a chat alone that the person stopped", () => {
    expect(decide({ to: there }, { setting: always, chat: { ...chat, stoppedByPerson: true } })).toBe("stopped-by-person");
  });

  it("says why, and what to do where there is something to do", () => {
    for (const words of Object.values(AGENT_HANDOVER_REFUSALS)) expect(words).toMatch(/^[A-Z8][^\n]+\.$/);
  });

  it("says why work ended without being done, and nothing of the rest", () => {
    expect(agentHandoverEnded("refused", "no-access")).toBe("The person may not run agents there.");
    expect(agentHandoverEnded("failed", "no-access")).toBe("This work was ended before it was done, because the person has no access there any more.");
    expect(agentHandoverEnded("failed", "unanswered")).toBe("This work was ended before it was done. The person didn't answer in time, so nothing was decided. Say what is open and end your turn.");
    expect([agentHandoverEnded("failed", null), agentHandoverEnded("dropped", null), agentHandoverEnded("stopped", null)])
      .toEqual(["This work was cut off there before it was done.", "This work was dropped before it began.", "This work was stopped before it was done."]);
    for (const state of ["waiting", "asking", "queued", "running", "needs_answer", "done"] as const) expect(agentHandoverEnded(state, null)).toBeNull();
  });
});
