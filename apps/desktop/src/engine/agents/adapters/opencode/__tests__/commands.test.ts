import { describe, expect, it } from "vitest";
import type { ContentBlock } from "@zeros/protocol/agent-events";
import { translateUpdate } from "../../acp/translate";
import { openCodeEmptyPromptNotice } from "../commands";
import { openCodeDescriptor } from "../descriptor";

const command = { name: "fixture", description: "Run the fixture" };
const compact = { name: "compact", description: "Compact the session" };
const skill = { name: "report", description: "Write a report" };
const catalog = [command, compact, skill];

function notice(prompt: ContentBlock[], availableCommands = catalog, runtimeVersion: string | undefined = "2.4.4") {
  return openCodeEmptyPromptNotice({ prompt, availableCommands, runtimeVersion, turnId: "user-1" });
}

// OpenCode 2.4.4's native command inventory, with shortened skill descriptions.
const wireCatalog = [
  { name: "init", description: "guided AGENTS.md setup" },
  { name: "review", description: "review changes [commit|branch|pr], defaults to uncommitted" },
  { name: "goal", description: "keep working until an objective is met [pause|resume|clear]" },
  { name: "automation", description: "create an automation, or list, pause, resume and delete this project's automations" },
  { name: "fixture", description: "" },
  compact,
  { name: "opencode", description: "Use this skill for questions about OpenCode." },
  { name: "report", description: "Collect diagnostics for an OpenCode issue." },
  { name: "browser", description: "Use the in-app browser." },
];

function advertise(rows: readonly unknown[], runtimeVersion?: string) {
  const update = { sessionUpdate: "available_commands_update", availableCommands: rows };
  openCodeDescriptor.onSessionUpdate?.(update, {
    sessionId: "execution", nativeSessionId: "native-session", runtimeVersion,
    emit() {}, forwardChildUpdate() {}, finishChild() {}, bindChild() {},
  });
  const translated = translateUpdate(update, new Set());
  return translated?.sessionUpdate === "available_commands_update" ? translated.availableCommands : undefined;
}

describe("OpenCode command and skill advertisements", () => {
  it("classifies the captured OpenCode 2.4.4 catalog", () => {
    const items = advertise(wireCatalog, "2.4.4");
    expect(items?.map(({ name, description }) => ({ name, description }))).toEqual(wireCatalog);
    expect(items?.filter(row => row.kind === "command").map(row => row.name))
      .toEqual(["init", "review", "goal", "automation", "fixture", "compact"]);
    expect(items?.filter(row => row.kind === "skill").map(row => row.name)).toEqual(["opencode", "report", "browser"]);
  });

  it.each([
    { version: undefined, rows: wireCatalog },
    { version: "2.4.5", rows: wireCatalog.map(row => row.name === "report" ? { ...row, kind: "skill" } : row) },
    { version: "2.4.4", rows: [...wireCatalog, compact] },
    { version: "2.4.4", rows: [command, skill] },
  ])("keeps the command fallback for an unknown or ambiguous catalog ($version)", ({ version, rows }) => {
    const items = advertise(rows, version);
    expect(items?.map(({ name, description }) => ({ name, description })))
      .toEqual(rows.map(({ name, description }) => ({ name, description })));
    expect(items?.every(row => !Object.hasOwn(row, "kind"))).toBe(true);
  });
});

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
