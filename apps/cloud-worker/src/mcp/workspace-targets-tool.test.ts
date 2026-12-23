import { expect, it, vi } from "vitest";
import { LOCAL_COMMAND_LIMITS, localCommandWaitMs, type CommandTarget, type LocalCommandInput, type LocalCommandResult } from "@zeros/protocol/local-commands";
import { WorkspaceAgentTools } from "./agent-tools";
import { WORKSPACE_TOOL_TIMEOUT_MS } from "./workspace-tools";

type Text = { isError?: boolean; content: Array<{ text: string }> };
const signal = () => new AbortController().signal;
function setup(workspaces: boolean, targets: readonly CommandTarget[] = []) {
  let result: LocalCommandResult = { outcome: "completed", code: 0, mac: "w-9" };
  const run = vi.fn(async (_input: LocalCommandInput, _signal: AbortSignal) => ({ result, acknowledge: async () => {} }));
  const tools = new WorkspaceAgentTools({ assertCurrent: () => {}, terminalOutput: async () => undefined, diff: async () => ({ text: "", truncated: false }),
    localCommands: { run, checkout: "/tmp", targets: async () => targets, workspaces } });
  return { tools, run, text: async (next?: LocalCommandResult, input: Record<string, unknown> = { command: "ls", workspace: "w-9" }) => {
    if (next) result = next;
    return (await tools.callTool("RunLocalCommand", input, signal()) as Text).content[0]!.text;
  } };
}
const listed = async (f: ReturnType<typeof setup>) => (await f.tools.callTool("ListCommandTargets", {}, signal()) as Text).content[0]!.text;

it("offers workspace only when the configuration does, and otherwise leaves the definitions alone", async () => {
  const off = setup(false), on = setup(true);
  const definitions = (f: typeof on) => f.tools.listTools().filter(tool => ["RunLocalCommand", "ListCommandTargets"].includes(tool.name));
  expect(JSON.stringify(definitions(off))).not.toMatch(/workspaces|"workspace":/);
  expect(await off.text()).toContain("INVALID_INPUT"); expect(off.run).not.toHaveBeenCalled();
  expect(await listed(off)).toBe("No Macs or paired computers are available for this chat's latest sender.");
  expect(definitions(on)[0]!.inputSchema.properties).toHaveProperty("workspace.description",
    expect.stringMatching(/If that workspace is shared, the command there has no GitHub access and none of the person's own variables\.$/));
  expect(await on.text()).toBe("outcome: completed\nworkspace: w-9\nexit code: 0\n");
  expect(on.run.mock.calls[0]![0]).toEqual({ command: "ls", workspace: "w-9" });
  for (const other of [{ mac: "Studio" }, { device: "Box" }]) expect(await on.text(undefined, { command: "ls", workspace: "w-9", ...other })).toContain("INVALID_INPUT");
  expect(await listed(on)).toBe("No Macs, paired computers or other workspaces are available for this chat's latest sender.");
});

it("lists other workspaces with their title and whether they sleep", async () => {
  expect(await listed(setup(true, [{ kind: "workspace", name: "w-9", title: "Fix \u202eexport", state: "sleeping" }, { kind: "workspace", name: "w-4", title: null, state: "running" }]))).toBe([
    "2 targets:",
    "- Cloud workspace \"w-9\" (\"Fix export\"): Linux, bash, sleeping, wakes for the command (use workspace: \"w-9\")",
    "- Cloud workspace \"w-4\": Linux, bash, running (use workspace: \"w-4\")",
  ].join("\n"));
});

it("says why a command didn't run in another workspace, and never that one that may have run didn't", async () => {
  const f = setup(true), says = async (result: LocalCommandResult) => (await f.text(result)).split("\n").find(line => !/^(outcome|workspace|error): /.test(line));
  expect(await says({ outcome: "failed", error: "workspace_not_started", mac: "w-9" })).toBe("w-9 couldn’t be started. The command was not run.");
  expect(await says({ outcome: "failed", error: "workspace_outdated", mac: "w-9" })).toBe("w-9 can’t run commands yet. It can after its next start.");
  expect(await says({ outcome: "failed", error: "workspace_not_found" })).toMatch(/^No workspace of this person has that name/);
  expect(await says({ outcome: "failed", error: "workspace_ambiguous", workspaces: ["w-9 · Export", "w-4 · Export"] })).toContain('"w-9 · Export", "w-4 · Export". Name one of them.');
  expect(await says({ outcome: "failed", error: "no_approver", mac: "w-9" })).toMatch(/nobody was asked and the command did not run/);
  expect(await says({ outcome: "failed", error: "cwd_not_found", mac: "w-9" })).toBe("That directory does not exist in w-9; the command did not run.");
  expect(await says({ outcome: "denied", mac: "w-9" })).toBe("The person declined this command; it did not run.");
  expect(await says({ outcome: "approval_timed_out", mac: "w-9" })).toMatch(/^No one approved the command in the Zeros app within 120 s/);
  expect(await says({ outcome: "command_timed_out", mac: "w-9" })).toBe("The command ran past its timeout in w-9 and was stopped.");
  for (const mayHaveRun of [true, undefined]) expect(await says({ outcome: "interrupted", mac: "w-9", ...(mayHaveRun ? { mayHaveRun } : {}) })).toMatch(/so it may have run; it was not run again\.$/);
  expect(await says({ outcome: "disabled" })).toBe("Local commands are turned off for this organization.");
  expect(await says({ outcome: "completed", code: 0, stdout: "x", stdoutTruncated: true, mac: "w-9" })).toBe("exit code: 0");
  expect(await f.text()).toContain("[stdout truncated in the workspace at 1 MiB]");
});

it("keeps an agent waiting for an answer in the last second, a slow wake and the longest command", () => {
  const longest = localCommandWaitMs({ workspace: "w-9", timeoutMs: LOCAL_COMMAND_LIMITS.extendedTimeoutMs });
  expect(longest).toBeGreaterThan(LOCAL_COMMAND_LIMITS.approvalMs + LOCAL_COMMAND_LIMITS.wakeMs + LOCAL_COMMAND_LIMITS.extendedTimeoutMs);
  expect(WORKSPACE_TOOL_TIMEOUT_MS).toBeGreaterThanOrEqual(longest + 10_000);
});
