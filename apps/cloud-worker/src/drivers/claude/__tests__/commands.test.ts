import { afterEach, expect, it } from "vitest";
import type { AvailableCommand, SessionNotification } from "@zeros/protocol/agent-events";
import { ClaudeDriver } from "../driver";
import { FakeQuery, input, nativeId, result, text, tick } from "./fake-query";

const drivers: ClaudeDriver[] = [];
afterEach(async () => { for (const driver of drivers.splice(0)) await driver.dispose(); });

async function setup(read: () => Promise<unknown[]>) {
  const queries: FakeQuery[] = [], events: SessionNotification[] = [];
  const driver = new ClaudeDriver({ executable: "/fixture/claude", environment: {}, query: args => {
    const query = new FakeQuery(args); queries.push(query);
    Object.assign(query, { supportedCommands: read });
    return query;
  } });
  drivers.push(driver); driver.onEvent(event => events.push(event)); await driver.open(input);
  const lists = () => events.flatMap(event => event.update.sessionUpdate === "available_commands_update" ? [event.update.availableCommands] : []);
  return { driver, queries, lists };
}

it("publishes the session's built-in, custom, plugin and skill commands after init", async () => {
  const t = await setup(async () => [
    { name: "review", description: "Review a pull request", argumentHint: "" },
    { name: "foo", description: "Custom command", argumentHint: " <topic> " },
    { name: "plugin:lint", description: "Plugin command", argumentHint: "" },
    { name: "deploy", description: "Deploy skill", argumentHint: "" },
    { name: "", description: "Unnamed" },
  ]);
  const turn = t.driver.prompt(text("Hello")), query = t.queries[0];
  const message = await query.read();
  expect(t.lists()).toEqual([]);
  query.push({ type: "system", subtype: "init", session_id: nativeId, skills: ["deploy"] });
  query.push(result(message.uuid, { uuid: "result-1" }));
  await turn; await tick();
  expect(t.lists()).toEqual([[
    { name: "review", description: "Review a pull request", kind: "command" },
    { name: "foo", description: "Custom command", kind: "command", input: { hint: "<topic>" } },
    { name: "plugin:lint", description: "Plugin command", kind: "command" },
    { name: "deploy", description: "Deploy skill", kind: "skill" },
  ] satisfies AvailableCommand[]]);
});

it("replaces the list on commands_changed and drops an older read that lands later", async () => {
  let release!: (commands: unknown[]) => void;
  const t = await setup(() => new Promise(resolve => { release = resolve; }));
  const turn = t.driver.prompt(text("Hello")), query = t.queries[0];
  const message = await query.read();
  query.push({ type: "system", subtype: "init", session_id: nativeId, skills: ["deploy"] });
  await tick();
  query.push({ type: "system", subtype: "commands_changed", session_id: nativeId,
    commands: [{ name: "deploy", description: "Deploy skill", argumentHint: "" }, { name: "bar", description: "New command", argumentHint: "" }] });
  await tick();
  release([{ name: "stale", description: "Old list", argumentHint: "" }]);
  query.push(result(message.uuid, { uuid: "result-1" }));
  await turn; await tick();
  expect(t.lists()).toEqual([[
    { name: "deploy", description: "Deploy skill", kind: "skill" },
    { name: "bar", description: "New command", kind: "command" },
  ]]);
});

it("keeps the turn when the command read fails", async () => {
  const t = await setup(async () => { throw new Error("account detail"); });
  const turn = t.driver.prompt(text("Hello")), query = t.queries[0];
  const message = await query.read();
  query.push({ type: "system", subtype: "init", session_id: nativeId });
  query.push(result(message.uuid, { uuid: "result-1" }));
  await expect(turn).resolves.toMatchObject({ stopReason: "end_turn" });
  await tick();
  expect(t.lists()).toEqual([]);
});

it("publishes the session's agents for the composer's @ menu", async () => {
  const queries: FakeQuery[] = [], events: SessionNotification[] = [];
  const driver = new ClaudeDriver({ executable: "/fixture/claude", environment: {}, query: args => {
    const query = new FakeQuery(args); queries.push(query);
    Object.assign(query, { supportedCommands: async () => [], supportedAgents: async () => [
      { name: "reviewer", description: "Reviews a diff", model: "sonnet" }, { name: "" }, { name: "reviewer", description: "Duplicate" },
    ] });
    return query;
  } });
  drivers.push(driver); driver.onEvent(event => events.push(event)); await driver.open(input);
  const turn = driver.prompt(text("Hello")), query = queries[0];
  const message = await query.read();
  query.push({ type: "system", subtype: "init", session_id: nativeId });
  query.push(result(message.uuid, { uuid: "result-1" }));
  await turn; await tick();
  expect(events.flatMap(event => event.update.sessionUpdate === "available_subagents_update" ? [event.update.availableSubagents] : []))
    .toEqual([[{ name: "reviewer", description: "Reviews a diff", model: "sonnet" }]]);
});
