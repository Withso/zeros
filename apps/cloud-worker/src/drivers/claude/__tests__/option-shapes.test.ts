import { afterEach, expect, it, vi } from "vitest";
import { claudeFlagSettingsProblems, claudeSdkOptionProblems } from "../../../../../../scripts/__tests__/claude-sdk-option-shapes";
import { ClaudeDriver } from "../driver";
import { harness, input, result, text } from "./fake-query";

const drivers: ClaudeDriver[] = [];
afterEach(async () => { for (const driver of drivers.splice(0)) await driver.dispose(); });

it.each([
  { name: "a default chat", extra: {} },
  { name: "a Bypass chat that asks questions", extra: { modeId: "bypass", onQuestion: vi.fn(async () => ({ outcome: { outcome: "dismissed" as const } })) } },
  { name: "a Plan chat at max effort with Fast", extra: { modeId: "plan", effort: "max", fast: true } },
])("sends only option shapes the SDK accepts for $name, including live settings changes", async ({ extra }) => {
  const h = harness(), driver = new ClaudeDriver({ query: h.query, executable: "/fixture/claude", environment: {} });
  drivers.push(driver);
  await driver.open({ ...input, onPermission: vi.fn(async () => ({ outcome: { outcome: "cancelled" as const } })), ...extra });
  const turn = driver.prompt(text("hi")), query = h.queries[0]!, sent = await query.read();
  expect(claudeSdkOptionProblems(query.args.options)).toEqual([]);
  await driver.updateConfig({ effort: "ultracode", fast: false });
  await driver.updateConfig({ fast: true });
  for (const settings of query.flagSettings) expect(claudeFlagSettingsProblems(settings)).toEqual([]);
  query.push(result(sent.uuid)); await turn;
});

it("flags the shapes the SDK refuses", () => {
  expect(claudeSdkOptionProblems({ hooks: { PreToolUse: { hooks: [] } as never } })).toEqual(["hooks.PreToolUse is not an array"]);
  expect(claudeSdkOptionProblems({ hooks: { Stop: [{ hooks: (async () => ({})) as never }] } })).toEqual(["hooks.Stop[0].hooks is not an array"]);
  expect(claudeSdkOptionProblems({ agents: { a: { description: "", prompt: "", mcpServers: [{ x: { type: "sdk" } }] } as never } })).toEqual(["agents.a carries an in-process SDK MCP server"]);
  expect(claudeSdkOptionProblems({ agents: { a: { description: "", prompt: "", limit: 1n } as never } })).toEqual(["agents.a carries a BigInt"]);
  expect(claudeFlagSettingsProblems({ effortLevel: "high", hook: () => undefined })).toEqual(["flag settings carry a function"]);
});
