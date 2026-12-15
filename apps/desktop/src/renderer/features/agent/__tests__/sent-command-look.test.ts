// @vitest-environment jsdom
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AgentTextMessage } from "../use-agent-session";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { TextMessage } from "../renderers/text-message";
import type { RendererContext } from "../renderers/types";
import { MentionPillView } from "../composer-editor/pill-views";
import { sentCommandRuns } from "../composer-editor/slash-command-match";
import { skillFileName } from "../mentions";

const commands = [
  { name: "review", description: "Review" },
  { name: "release-notes", description: "Notes", kind: "skill" as const },
];

function bubble(message: Partial<AgentTextMessage>, slashCommands: RendererContext["slashCommands"] = commands) {
  return renderToStaticMarkup(h(TooltipProvider, {
    children: h(TextMessage, {
      message: { kind: "text", id: "m", createdAt: 1, role: "user", text: "", ...message } as AgentTextMessage,
      ctx: { attachmentCwd: "/repo", isStreaming: false, slashCommands } as RendererContext,
    }),
  }));
}

describe("sent commands and skills", () => {
  it("splits a prompt the way the composer showed it, without changing its text", () => {
    const text = "/review the diff, then /release-notes and /unknown src/review";
    const runs = sentCommandRuns(text, commands);
    expect(runs).toEqual([
      { type: "command", text: "/review" },
      { type: "text", text: " the diff, then " },
      { type: "skill", name: "release-notes" },
      { type: "text", text: " and /unknown src/review" },
    ]);
    expect(runs.map(run => run.type === "skill" ? `/${run.name}` : run.text).join("")).toBe(text);
  });

  it("tints a sent command and shows a sent skill as its chip", () => {
    const html = bubble({ text: "/review focus on auth", segments: [{ type: "text", text: "/review focus on auth" }] });
    expect(html).toMatch(/<span data-slash-command="" class="text-yellow-text">\/review<\/span> focus on auth/);
    const skill = bubble({ text: "Write notes with /release-notes" });
    expect(skill).toContain("data-skill-pill");
    expect(skill).toMatch(/>release-notes<\/span>/);
    expect(skill).not.toContain("/release-notes");
  });

  it("leaves unknown commands, automatic prompts and other chats as plain text", () => {
    expect(bubble({ text: "/review it" }, [])).not.toContain("data-slash-command");
    expect(bubble({ text: "/review it", autoAction: "create-pr" })).not.toContain("data-slash-command");
  });
});

describe("skill file pills", () => {
  it("reads as the skill's name instead of SKILL.md", () => {
    expect(skillFileName(".claude/skills/release-notes/SKILL.md")).toBe("release-notes");
    expect(skillFileName("SKILL.md")).toBeNull();
    expect(skillFileName("docs/README.md")).toBeNull();
    const html = renderToStaticMarkup(h(TooltipProvider, {
      children: h(MentionPillView, { label: "SKILL.md", path: "skills/deploy/SKILL.md", kind: "file" }),
    }));
    expect(html).toMatch(/>deploy<\/span>/);
    expect(html).not.toContain(">SKILL.md<");
  });
});
