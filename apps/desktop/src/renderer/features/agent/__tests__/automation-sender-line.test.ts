import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

const offered = vi.hoisted(() => ({ on: true }));
vi.mock("../../automations/automations-access", () => ({ useAutomationsOffered: () => offered.on }));
vi.mock("../markdown", () => ({ Markdown: ({ children }: { children: string }) => children }));
import { TooltipProvider } from "../../../shared/ui/primitives";
import { TurnPromptHeader } from "../turn-container";

const automation = { automationId: "au_1", runId: "ru_1", name: "Release notes", startedBy: "schedule" as const, at: "2026-12-30T16:20:00Z", late: false, event: null, asker: null };
const drawn = (sent: object) => renderToStaticMarkup(h(TooltipProvider, { children: h(TurnPromptHeader, { originalText: "Add one line", ...sent, children: "Add one line" }) }));

it("names the automation above its message, and changes no other message", () => {
  offered.on = true;
  const html = drawn({ automation });
  expect(html).toMatch(/Sent by<\/span>.*Release notes/s);
  expect(html.indexOf("data-automation-sender")).toBeLessThan(html.indexOf("data-user-bubble"));
  const plain = drawn({});
  expect(plain).not.toContain("data-automation-sender");
  offered.on = false;
  expect(drawn({ automation })).toBe(plain);
});
