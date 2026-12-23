import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { LOCAL_COMMAND_OUTCOMES, type LocalCommandInput, type LocalCommandResult, type LocalCommandTarget } from "@zeros/protocol/local-commands";
import { WorkspaceAgentTools, shownTargetName } from "./agent-tools";
import { LocalCommandTargetsLimitedError } from "../local-commands/client";

type Text = { isError?: boolean; content: Array<{ text: string }> };
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const signal = () => new AbortController().signal;

function tools(options: { reason?: boolean; result?: LocalCommandResult; targets?: (signal: AbortSignal) => Promise<readonly LocalCommandTarget[]> } = {}) {
  let next: LocalCommandResult = options.result ?? { outcome: "completed", code: 0, mac: "Studio" } as LocalCommandResult;
  const run = vi.fn(async (_input: LocalCommandInput, _signal: AbortSignal) => ({ result: next, acknowledge: async () => {} }));
  const instance = new WorkspaceAgentTools({ assertCurrent: () => {}, terminalOutput: async () => undefined, diff: async () => ({ text: "", truncated: false }),
    localCommands: { run, checkout: "/tmp", reason: options.reason, ...(options.targets ? { targets: options.targets } : {}) } });
  return { tools: instance, run, set: (result: LocalCommandResult) => { next = result; } };
}

/** Every outcome's text for a few result shapes, as the Mac path has always written them. */
async function outcomeTexts(f: ReturnType<typeof tools>, input: Record<string, unknown> = { command: "ls" }) {
  const texts: string[] = [];
  for (const outcome of LOCAL_COMMAND_OUTCOMES) for (const extra of [{}, { mac: "Studio" }, { error: "cwd_not_found" }, { mayHaveRun: true }]) {
    if ("error" in extra && outcome !== "failed") continue;
    if ("mayHaveRun" in extra && outcome !== "interrupted") continue;
    f.set({ outcome, ...(outcome === "completed" ? { code: 0 } : {}), ...extra } as LocalCommandResult);
    texts.push(((await f.tools.callTool("RunLocalCommand", input, signal())) as Text).content[0].text);
  }
  return texts;
}

describe("device commands off (no targets lister)", () => {
  // Hashes recorded by running this file's own checks against main's agent-tools.ts before device commands: the Mac
  // definitions, tool names and outcome texts stay byte-identical.
  it.each([[false, "a5a57dbe881dc8be843886b3e84cdb66180c17e3f8c5fe8310e9169daba2ed7a"], [true, "9c35a2f1de5007c3509194e9c057d4a823d321a793c2c0e03ecbbb69abf14752"]] as const)(
    "keeps RunLocalCommand exactly as before and offers neither device nor ListCommandTargets (reason %s)", async (reason, definition) => {
      const f = tools({ reason });
      const listed = f.tools.listTools();
      expect(sha(listed.map(tool => tool.name))).toBe("5ffa06952f65991f990914e4596ee5c3be24255b311ff328348ebe0cc22a9e63");
      expect(listed.map(tool => tool.name)).not.toContain("ListCommandTargets");
      const run = listed.find(tool => tool.name === "RunLocalCommand")!;
      expect(sha(run)).toBe(definition);
      expect((run.inputSchema as unknown as { properties: Record<string, unknown> }).properties).not.toHaveProperty("device");
      expect(sha(await outcomeTexts(f))).toBe("34a403cdae8d1185796f38295d79b86ea9f7fc055c0390e71195074c7673ae2c");
      await expect(f.tools.callTool("ListCommandTargets", {}, signal())).rejects.toThrow();
      const refused = await f.tools.callTool("RunLocalCommand", { command: "ls", device: "Build box" }, signal()) as Text;
      expect(refused.isError).toBe(true); expect(refused.content[0].text).toContain("INVALID_INPUT");
      expect(f.run.mock.calls.some(([input]) => "device" in input)).toBe(false);
    });
});

const target = (overrides: Partial<LocalCommandTarget>): LocalCommandTarget =>
  ({ kind: "device", name: "Build box", platform: "linux", shell: "posix", reachable: true, isDefault: false, ...overrides });

describe("device commands on", () => {
  it("offers device and ListCommandTargets, and sends device to the control plane", async () => {
    const f = tools({ targets: async () => [] });
    const listed = f.tools.listTools();
    expect(listed.map(tool => tool.name)).toContain("ListCommandTargets");
    const run = listed.find(tool => tool.name === "RunLocalCommand")!;
    expect((run.inputSchema as unknown as { properties: Record<string, unknown> }).properties).toHaveProperty("device");
    expect(run.description).toMatch(/ListCommandTargets/);
    f.set({ outcome: "completed", code: 0, mac: "Build box" } as LocalCommandResult);
    const done = await f.tools.callTool("RunLocalCommand", { command: "uname", device: "Build box" }, signal()) as Text;
    expect(f.run.mock.calls[0]![0]).toEqual({ command: "uname", device: "Build box" });
    expect(done.content[0].text.split("\n").slice(0, 2)).toEqual(["outcome: completed", "device: Build box"]);
    const both = await f.tools.callTool("RunLocalCommand", { command: "uname", device: "Build box", mac: "Studio" }, signal()) as Text;
    expect(both.isError).toBe(true);
  });

  it("lists each target with its platform, shell, reachability and the argument to name it", async () => {
    const listing = vi.fn(async () => [target({ kind: "mac", name: "Studio", platform: "darwin", isDefault: true }),
      target({}), target({ name: "Gaming PC", platform: "win32", shell: "powershell", reachable: false })]);
    const f = tools({ targets: listing });
    const listed = await f.tools.callTool("ListCommandTargets", {}, signal()) as Text;
    expect(listed.isError).toBeFalsy();
    expect(listed.content[0].text).toBe([
      "3 targets:",
      "- Mac \"Studio\": macOS, login shell, reachable, the Mac the latest message came from (the default) (use mac: \"Studio\")",
      "- paired computer \"Build box\": Linux, login shell, reachable (use device: \"Build box\")",
      "- paired computer \"Gaming PC\": Windows, PowerShell, not reachable now (use device: \"Gaming PC\")",
    ].join("\n"));
    expect((await tools({ targets: async () => [] }).tools.callTool("ListCommandTargets", undefined, signal()) as Text).content[0].text)
      .toBe("No Macs or paired computers are available for this chat's latest sender.");
    expect((await f.tools.callTool("ListCommandTargets", { chatId: "other" }, signal()) as Text).isError).toBe(true);
    expect(listing).toHaveBeenCalledOnce();
  });

  it("cleans a bidi-laden name before the model sees it, and marks it as not nameable", async () => {
    const name = "Build\u202e xob\u2066 \u0085box\u2028\u200f";
    expect(shownTargetName(name)).toBe("Build xob box");
    expect(shownTargetName(`  ${"e\u0301".repeat(120)}`)).toBe("\u00e9".repeat(100));
    const f = tools({ targets: async () => [target({ name })] });
    const text = (await f.tools.callTool("ListCommandTargets", {}, signal()) as Text).content[0].text;
    expect(text).toBe("1 target:\n- paired computer \"Build xob box\": Linux, login shell, reachable (its name holds characters removed here, so it can't be named)");
    expect(text).not.toMatch(/[\u202a-\u202e\u2066-\u2069\u200e\u200f\u2028\u2029\u0080-\u009f]/);
    f.set({ outcome: "denied", mac: name } as LocalCommandResult);
    const ran = (await f.tools.callTool("RunLocalCommand", { command: "ls", device: "Build xob box" }, signal()) as Text).content[0].text;
    expect(ran).toBe("outcome: denied\ndevice: Build xob box\nThe person declined this command on Build xob box; it did not run.\n");
  });

  it("answers a rate-limited list with a fixed refusal, and any other failure as unavailable", async () => {
    const limited = await tools({ targets: async () => { throw new LocalCommandTargetsLimitedError(); } }).tools.callTool("ListCommandTargets", {}, signal()) as Text;
    expect(limited).toEqual({ isError: true, content: [{ type: "text", text: JSON.stringify({ code: "RATE_LIMITED",
      message: "Not listed: this chat asked for targets too often. Wait a minute before asking again." }) }] });
    const down = await tools({ targets: async () => { throw new Error("socket hang up"); } }).tools.callTool("ListCommandTargets", {}, signal()) as Text;
    expect(down.isError).toBe(true); expect(down.content[0].text).toContain("UNAVAILABLE"); expect(down.content[0].text).not.toContain("socket");
  });

  it("words a paired computer's outcomes for that computer, and keeps the Mac's texts for the Mac", async () => {
    const f = tools({ targets: async () => [] });
    const text = async (result: Partial<LocalCommandResult>, input: Record<string, unknown> = { command: "ls", device: "Build box" }) => {
      f.set({ mac: "Build box", ...result } as LocalCommandResult);
      return ((await f.tools.callTool("RunLocalCommand", input, signal())) as Text).content[0].text.split("\n").slice(2).join("\n").trimEnd();
    };
    expect(await text({ outcome: "failed" })).toBe("The shell on Build box could not start the command; it did not run.");
    expect(await text({ outcome: "failed", error: "cwd_not_found" })).toMatch(/^That directory does not exist on Build box; the command did not run\.\n/);
    expect(await text({ outcome: "approval_timed_out" })).toMatch(/^No one approved the command on Build box or in the Zeros app within 120 s/);
    expect(await text({ outcome: "mac_not_connected" })).toMatch(/not reachable for this workspace.*Call ListCommandTargets/);
    expect(await text({ outcome: "interrupted", mayHaveRun: false })).toBe("Build box restarted before the command started; it did not run and was not run again.");
    expect(await text({ outcome: "interrupted", mayHaveRun: true })).toBe("Build box restarted while the command was running, so it may have run; it was not run again.");
    expect(await text({ outcome: "interrupted" })).toBe("Build box restarted while the command was running, so it may have run; it was not run again.");
    expect(await text({ outcome: "denied" })).toBe("The person declined this command on Build box; it did not run.");
    expect(await text({ outcome: "completed", code: 0, stdout: "x", stdoutTruncated: true })).toContain("[stdout truncated on the computer at 1 MiB]");
    // The Mac path keeps its texts; a miss points at ListCommandTargets only because it is offered here.
    for (const [said, words] of [[{}, "restarted before the command finished; it"], [{ mayHaveRun: true }, "restarted while the command was running, so it may have run; it"],
      [{ mayHaveRun: false }, "restarted before the command started; it did not run and"]] as const)
      expect(await text({ outcome: "interrupted", mac: "Studio", ...said }, { command: "ls" })).toBe(`The Zeros app on Studio ${words} was not run again.`);
    expect(await text({ outcome: "failed", mac: "Studio" }, { command: "ls" })).toBe("The login shell on Studio could not start the command; it did not run.");
    expect(await text({ outcome: "completed", code: 0, stdout: "x", stdoutTruncated: true, mac: "Studio" }, { command: "ls" })).toContain("[stdout truncated on the Mac at 1 MiB]");
    expect(await text({ outcome: "mac_not_connected", mac: "Studio" }, { command: "ls", mac: "Studio" }))
      .toBe("That Mac is not connected to this workspace, so the command did not run. Call ListCommandTargets to see which Macs are connected.");
  });
});
