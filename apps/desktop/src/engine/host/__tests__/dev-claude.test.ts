import { existsSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { devClaudeText } from "../dev-claude";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: vi.fn() }));

async function collect(source: AsyncIterable<string>) {
  const result: string[] = [];
  for await (const text of source) result.push(text);
  return result;
}

function reply(messages: unknown[]) {
  const close = vi.fn();
  const stream = Object.assign((async function* () { yield* messages; })(), { close });
  vi.mocked(query).mockReturnValueOnce(stream as unknown as ReturnType<typeof query>);
  return close;
}

const delta = (text: string) => ({
  type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } },
});
const request = () => ({ prompt: "test prompt", signal: new AbortController().signal });

it("uses only a private temporary home and the host's key, with tools and persistence off", async () => {
  const close = reply([
    { type: "system", subtype: "init", tools: [] },
    delta("one"), delta(" two"), { type: "result", subtype: "success", result: "one two", is_error: false },
  ]);
  const generate = devClaudeText({ apiKey: "test-only" });
  expect(await collect(generate(request()))).toEqual(["one", " two"]);
  const { prompt, options } = vi.mocked(query).mock.calls.at(-1)![0];
  expect(prompt).toBe("test prompt");
  expect(options).toMatchObject({
    tools: [], settingSources: [], strictMcpConfig: true, plugins: [], persistSession: false, maxTurns: 1,
    permissionMode: "dontAsk", settings: { disableAllHooks: true }, extraArgs: { bare: null, "disable-slash-commands": null },
  });
  expect(options!.env!.ANTHROPIC_API_KEY).toBe("test-only");
  expect(options!.env!.ANTHROPIC_BASE_URL).toBeUndefined();
  expect(options!.env!.HOME).toBe(options!.cwd);
  expect(existsSync(options!.cwd!)).toBe(false);
  expect(close).toHaveBeenCalledOnce();
});

it("will not use ambient authentication or launch after a stop", async () => {
  expect(() => devClaudeText({ apiKey: " " })).toThrow();
  const before = vi.mocked(query).mock.calls.length;
  const generate = devClaudeText({ loopbackPort: 12345 });
  await expect(collect(generate({ ...request(), signal: AbortSignal.abort() }))).rejects.toThrow();
  expect(vi.mocked(query)).toHaveBeenCalledTimes(before);
});

it.each([
  { type: "system", subtype: "init", tools: ["Bash"] },
  { type: "result", subtype: "error_during_execution", errors: ["private"] },
  { type: "assistant", error: "authentication_failed" },
])("closes on an unexpected provider response ($type)", async message => {
  const close = reply([message, delta("hidden")]);
  const generate = devClaudeText({ loopbackPort: 12345 });
  await expect(collect(generate(request()))).rejects.toThrow("Agent unavailable");
  expect(close).toHaveBeenCalledOnce();
});
