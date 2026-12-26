import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { codexCommandLeaves as leaves } from "../own-record";

const codexCommandLeaves = (file: string | null, id: string, ms?: number) => leaves(async () => file, id, ms);

function record(...items: (object | string)[]) {
  const dir = mkdtempSync(join(tmpdir(), "own-record-")), file = join(dir, "rollout.jsonl");
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(file, items.map(item => typeof item === "string" ? item : JSON.stringify({ type: "response_item", payload: item })).join("\n") + "\n");
  return { dir, file };
}
const call = (id: string, args: object | string) => ({ type: "function_call", name: "exec_command", call_id: id, arguments: typeof args === "string" ? args : JSON.stringify(args) });
const script = (id: string, input: string) => ({ type: "custom_tool_call", name: "exec", call_id: id, input });
const over = (id: string, text = "Script completed") => ({ type: "custom_tool_call_output", call_id: id, output: [{ type: "input_text", text: `${text}\nWall time 0.3 seconds\nOutput:\n` }] });
const out = 'await tools.exec_command({ cmd: "make", sandbox_permissions: "require_escalated" })', within = 'const r = await tools.exec_command({ cmd: "cat tools/a.ts" }); text(r.output)';

it("reads in Codex's own record whether the agent asked to leave the sandbox for that command", async () => {
  const { file } = record(call("a", { cmd: "ls" }), call("b", { cmd: "make", sandbox_permissions: "require_escalated" }), call("c", { cmd: "make", sandbox_permissions: "use_default" }), call("d", { cmd: "make", sandbox_permissions: "with_additional_permissions" }), call("e", "{ broken"));
  expect(await Promise.all(["a", "b", "c", "d", "e", "f"].map(id => codexCommandLeaves(file, id)))).toEqual(["no", "yes", "no", "yes", "unknown", "unknown"]);
  // The newest one counts.
  expect(await codexCommandLeaves(record(call("a", { cmd: "ls" }), call("a", { cmd: "make", sandbox_permissions: "require_escalated" })).file, "a")).toBe("yes");
});

it("reads the script that still runs when a command comes from one, since the question names neither", async () => {
  const asks = (...items: object[]) => codexCommandLeaves(record(...items).file, "exec-1");
  expect(await asks(script("s", within))).toBe("no");
  expect(await asks(script("s", out))).toBe("perhaps");
  // One that is over asked for nothing here, and one that goes on in the background may.
  expect(await asks(script("s", out), over("s"), script("t", within))).toBe("no");
  expect(await asks(script("s", out), over("s", "Script running with cell ID 4"), script("t", within))).toBe("perhaps");
  expect(await asks(script("s", out), over("s", "Script failed"))).toBe("unknown");
  // `notify` writes an answer while the script still runs, whatever it says.
  expect(await asks(script("s", out), { ...over("s"), output: "Script completed\nWall time" })).toBe("perhaps");
  expect(await asks({ ...script("s", out), name: "apply_patch" })).toBe("unknown");
});

it("doesn't take a script for one that stays inside when it doesn't write out what it asks for", async () => {
  const asks = (input: string) => codexCommandLeaves(record(script("s", input)).file, "exec-1");
  for (const input of ['await tools.exec_command(load("make"))', 'await tools.exec_command({ cmd: "make", ...load("how") })', 'await tools.exec_command({ cmd: "make", [load("key")]: load("value") })', 'const { exec_command } = tools; await exec_command(load("make"))',
    'await tools["exec" + "_command"](load("make"))', 'const run = tools.exec_command; await run(load("make"))', 'await go(tools, load("make"))', 'await tools.exec_command({ cmd: "make", "sandbo\\u0078_permissions": "x" })']) expect(await asks(input), input).toBe("perhaps");
  for (const input of ['const all = await Promise.all(["a", "b"].map(f => tools.exec_command({ cmd: `cat ${f}`, yield_time_ms: 1000 }))); text([...all].map(r => r.output).join("\\n"))',
    'await tools\n  .exec_command({\n    "cmd": "cd tools && npm test -- src/tools.ts"\n  })']) expect(await asks(input), input).toBe("no");
});

it("says that it doesn't know where the record is missing, is no plain file, or can't be read in time", async () => {
  const { dir, file } = record(call("a", { cmd: "ls" })), link = join(dir, "link.jsonl"); symlinkSync(file, link);
  expect(await Promise.all([null, join(dir, "none"), dir, link].map(path => codexCommandLeaves(path, "a")))).toEqual(Array(4).fill("unknown"));
  // The card doesn't wait for a Codex that doesn't answer.
  expect(await leaves(() => new Promise(() => {}), "a", 20)).toBe("unknown");
  expect(await leaves(async () => { throw new Error("gone"); }, "a")).toBe("unknown");
  expect(await codexCommandLeaves(record("no json", "", "{}", '{"payload":null}').file, "a")).toBe("unknown");
});

it("reads only the end of a long record, where the call stands when Codex asks", async () => {
  const filler = Array.from({ length: 60 }, (_, i) => over(`x${i}`, "x".repeat(100_000)));
  expect(await codexCommandLeaves(record(...filler, call("a", { sandbox_permissions: "require_escalated" })).file, "a")).toBe("yes");
  expect(await codexCommandLeaves(record(call("a", { cmd: "ls" }), ...filler).file, "a")).toBe("unknown");
});
