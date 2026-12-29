import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { SessionNotification } from "@zeros/protocol/agent-events";
import type { AgentToolMessage } from "@zeros/protocol/agent-messages";
import { ClaudeDriver } from "../driver";
import { SessionStore } from "../../../sessions/session-store";
import { harness, input, nativeId, result, text, tick } from "./fake-query";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const run of cleanup.splice(0).reverse()) await run(); });

const system = (subtype: string, fields: object) => ({ type: "system", subtype, session_id: nativeId, ...fields });
const compacting = system("status", { status: "compacting" });
const succeeded = system("status", { status: null, compact_result: "success" });
const boundary = system("compact_boundary", { compact_metadata: { trigger: "auto", pre_tokens: 168_000 } });
const hookInput = (summary: string, fields: object = {}) => ({
  hook_event_name: "PostCompact" as const, session_id: nativeId, transcript_path: "/fixture/transcript", cwd: input.cwd,
  trigger: "auto" as const, compact_summary: `<summary>\n${summary}\n</summary>`, ...fields,
});
const signal = { signal: new AbortController().signal };

async function setup() {
  const f = harness(), events: SessionNotification[] = [];
  const driver = new ClaudeDriver({ query: f.query, environment: {}, executable: "/fixture/claude" });
  cleanup.push(() => driver.dispose());
  driver.onEvent(event => events.push(event)); await driver.open(input);
  const hook = (index: number) => f.queries[index]!.args.options.hooks!.PostCompact![0]!;
  return { driver, events, hook, queries: f.queries };
}

it("saves what Claude kept with its own compaction row", async () => {
  const { driver, events, hook, queries } = await setup();
  const turn = driver.prompt(text("Work")), query = queries[0]!, sent = await query.read();
  const report = hook(0).hooks[0]!;
  // Claude holds the turn until the callback answers.
  expect(hook(0).timeout).toBeGreaterThanOrEqual(600);
  for (const summary of ["first", "second"]) {
    query.push(compacting); await tick();
    expect(await report(hookInput(summary), undefined, signal)).toEqual({});
    expect(await report(hookInput("from a subagent", { agent_id: "child" }), undefined, signal)).toEqual({});
    query.push(succeeded); query.push(boundary); await tick();
  }
  query.push(result(sent.uuid)); await turn;

  const directory = await mkdtemp(join(tmpdir(), "zeros-claude-compaction-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const store = await SessionStore.open(directory, "fixture");
  await store.upsert({ id: "chat", folder: "fixture", agentId: "claude" });
  for (const event of events) await store.fold("chat", event);
  await store.flush();
  const saved = (await SessionStore.open(directory, "fixture")).window("chat").messages
    .map(message => JSON.parse(message.payload) as AgentToolMessage).filter(message => message.toolKind === "compaction");
  expect(saved.map(({ title, status, rawInput, content }) => ({ title, status, rawInput, content }))).toEqual(["first", "second"].map(summary => ({
    title: "Context compacted", status: "completed", rawInput: { trigger: "auto", preTokens: 168_000 },
    content: [{ type: "content", content: { type: "text", text: summary } }],
  })));
});

it("ignores a stopped query's summary and answers Claude even when the row can't take one", async () => {
  const { driver, events, hook, queries } = await setup();
  const first = driver.prompt(text("Work")).catch(() => undefined), stopped = queries[0]!;
  await stopped.read(); stopped.push(compacting); await tick();
  const retired = hook(0).hooks[0]!;
  await driver.interrupt(); await first;
  const next = driver.prompt(text("Again")), query = queries[1]!, sent = await query.read();
  const count = events.length;
  expect(await retired(hookInput("old query"), undefined, signal)).toEqual({});
  query.push(compacting); query.push(succeeded); await tick();
  expect(JSON.stringify(events.slice(count))).not.toContain("old query");
  const close = driver.onEvent(() => { throw new Error("closed"); });
  await expect(hook(1).hooks[0]!(hookInput("late"), undefined, signal)).resolves.toEqual({});
  close();
  query.push(result(sent.uuid)); await next;
});
