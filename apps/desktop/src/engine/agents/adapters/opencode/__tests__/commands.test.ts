import { describe, expect, it } from "vitest";
import type { ContentBlock } from "@zeros/protocol/agent-events";
import { openCodeEmptyPromptNotice } from "../commands";
import { openCodeDescriptor } from "../descriptor";

const command = { name: "fixture", description: "Run the fixture" };
const compact = { name: "compact", description: "Compact the session" };
const skill = { name: "report", description: "Write a report" };
const catalog = [command, compact, skill];

function notice(prompt: ContentBlock[], availableCommands = catalog, runtimeVersion: string | undefined = "2.4.4") {
  return openCodeEmptyPromptNotice({ prompt, availableCommands, runtimeVersion, turnId: "user-1" });
}

describe("OpenCode custom command completion", () => {
  it("snapshots the advertised command and only stores neutral footer copy", () => {
    expect(openCodeDescriptor.emptyPromptNotice).toBe(openCodeEmptyPromptNotice);
    expect(notice([{ type: "text", text: "  /fixture arguments stay on the native prompt" }])).toEqual({
      sessionUpdate: "error_notice", noticeId: "opencode-command-completed-user-1",
      code: "opencode-command-completed", message: "OpenCode ran /fixture. This version does not stream its output.",
      display: "quiet", recoverable: true, severity: "warning",
    });
  });

  it("keeps unusual or oversized native command names out of the notice text", () => {
    for (const name of ["x".repeat(129), "https://fixture.invalid", "\u001b[31mfixture"]) {
      expect(notice([{ type: "text", text: `/${name}` }], [{ name, description: "Fixture" }, compact])?.message)
        .toBe("OpenCode ran the command. This version does not stream its output.");
    }
  });

  it.each(["automation", "build", "compact", "goal", "init", "plan", "review", "report", "unknown"])(
    "ignores /%s even when built-ins and skills are advertised",
    name => {
      const commands = catalog.some(command => command.name === name) || name === "unknown"
        ? catalog : [{ name, description: "Built-in" }, ...catalog];
      expect(notice([{ type: "text", text: `/${name}` }], commands)).toBeUndefined();
    },
  );

  it("declines unknown releases and incomplete or ambiguous native catalogs", () => {
    const prompt = [{ type: "text", text: "/fixture" }] as const;
    const input = { prompt, availableCommands: catalog, turnId: "user-1" };
    expect(openCodeEmptyPromptNotice(input)).toBeUndefined();
    for (const version of ["2.4.3", "2.4.5", "2.4.4-dev"]) {
      expect(notice([...prompt], catalog, version)).toBeUndefined();
    }
    for (const commands of [[], [command, skill], [compact, command], [command, compact, compact],
      [command, compact, command], [command, { ...compact, description: "Custom compact" }, skill]]) {
      expect(notice([...prompt], commands)).toBeUndefined();
    }
  });

  it("matches the native prompt prefix including annotations, text and attachment ordering", () => {
    const slash = { type: "text", text: "/fixture\nargument" } as const;
    const resource = { type: "resource", resource: { uri: "file:///snippet.txt", text: "excerpt" } } as const;
    expect(notice([{ type: "text", text: "  \n" }, slash, resource])).toBeDefined();
    expect(notice([{ type: "text", text: "synthetic context", annotations: { audience: ["assistant"] } }, slash])).toBeDefined();
    expect(notice([{ type: "text", text: "user-only context", annotations: { audience: ["user"] } }, slash])).toBeDefined();
    expect(notice([{ type: "text", text: "<system_instruction>Plain context</system_instruction>" }, slash])).toBeUndefined();
    expect(notice([{ ...slash, annotations: { audience: ["assistant"] } }])).toBeUndefined();
    expect(notice([resource, slash])).toBeUndefined();
    expect(notice([{ type: "text", text: "Please run /fixture" }])).toBeUndefined();
    expect(notice([{ type: "text", text: "/" }, { type: "text", text: "fixture" }])).toBeUndefined();
  });
});
