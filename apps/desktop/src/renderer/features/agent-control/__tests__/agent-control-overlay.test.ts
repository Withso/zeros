import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  AgentControlOverlayFrame,
  isAgentControlStopKey,
  isAgentControlStopTarget,
  readAgentControlOverlayState,
} from "../agent-control-overlay";

const key = (
  overrides: Partial<Parameters<typeof isAgentControlStopKey>[0]> = {},
) => ({
  key: "Escape",
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  isComposing: false,
  ...overrides,
});

describe("readAgentControlOverlayState", () => {
  it("accepts the state main sends", () => {
    // The page an agent controls in the Zeros browser answers to Esc; an
    // older main sends no escapeHint for it.
    expect(
      readAgentControlOverlayState({
        title: "Codex",
        detail: "Clicking…",
        visible: true,
      }),
    ).toEqual({ title: "Codex", detail: "Clicking…", visible: true, escapeHint: true });
    // The computer-use bar floats over the user's apps and never takes Esc.
    expect(
      readAgentControlOverlayState({
        title: "Codex",
        detail: "is using Safari",
        visible: true,
        escapeHint: false,
      }),
    ).toEqual({ title: "Codex", detail: "is using Safari", visible: true, escapeHint: false });
  });

  it("reads the Browser page's mode, Take over and click hint", () => {
    expect(
      readAgentControlOverlayState({
        title: "Codex",
        detail: "Clicking…",
        visible: true,
        mode: "paused",
        takeOver: true,
        attention: 3,
      }),
    ).toEqual({
      title: "Codex",
      detail: "Clicking…",
      visible: true,
      escapeHint: true,
      mode: "paused",
      takeOver: true,
      attention: 3,
    });
    expect(
      readAgentControlOverlayState({
        title: "Codex",
        detail: "",
        visible: true,
        mode: "nope",
        takeOver: "yes",
        attention: 1.5,
      }),
    ).toEqual({ title: "Codex", detail: "", visible: true, escapeHint: true });
  });

  it("ignores anything else", () => {
    for (const value of [
      null,
      undefined,
      "Codex",
      { title: "Codex", detail: "Clicking…" },
      { title: 1, detail: "", visible: true },
      { title: "Codex", detail: null, visible: true },
      { title: "Codex", detail: "", visible: "yes" },
      { title: "Codex", detail: "", visible: true, escapeHint: "no" },
    ]) {
      expect(readAgentControlOverlayState(value)).toBeNull();
    }
  });
});

describe("isAgentControlStopKey", () => {
  it("stops on Esc, as the page does", () => {
    expect(isAgentControlStopKey(key())).toBe(true);
    const shifted = { ...key(), shiftKey: true };
    expect(isAgentControlStopKey(shifted)).toBe(true);
  });

  it("leaves chords, other keys and IME composition alone", () => {
    expect(isAgentControlStopKey(key({ key: "Enter" }))).toBe(false);
    expect(isAgentControlStopKey(key({ metaKey: true }))).toBe(false);
    expect(isAgentControlStopKey(key({ ctrlKey: true }))).toBe(false);
    expect(isAgentControlStopKey(key({ altKey: true }))).toBe(false);
    expect(isAgentControlStopKey(key({ isComposing: true }))).toBe(false);
  });
});

describe("isAgentControlStopTarget", () => {
  // Stands in for a DOM element: only `closest` matters.
  const element = (insideButton: boolean) => {
    const target = {
      closest: (selector: string) =>
        selector === "button:not(:disabled)" && insideButton ? target : null,
    };
    return target as unknown as EventTarget;
  };

  it("is true only over an enabled button", () => {
    expect(isAgentControlStopTarget(element(true))).toBe(true);
    expect(isAgentControlStopTarget(element(false))).toBe(false);
    expect(isAgentControlStopTarget({} as EventTarget)).toBe(false);
    expect(isAgentControlStopTarget(null)).toBe(false);
  });
});

describe("AgentControlOverlayFrame", () => {
  const render = (visible: boolean, stopping = false) =>
    renderToStaticMarkup(
      createElement(AgentControlOverlayFrame, {
        state: { title: "Codex", detail: "Typing…", visible },
        stopping,
        onStop: () => undefined,
      }),
    );

  it("floats the pill at the bottom center with the view's insets", () => {
    const markup = render(true);
    // Matches agentControlOverlayBounds: 24px sides, 16px bottom.
    expect(markup).toMatch(
      /^<div class="flex h-screen items-end justify-center px-6 pb-4">/,
    );
    expect(markup).toContain('role="toolbar"');
    expect(markup).toContain(">Codex</strong>");
    expect(markup).toContain(">Typing…</span>");
    expect(markup).toContain('aria-label="Stop Codex"');
    expect(markup).toContain('aria-keyshortcuts="Escape"');
    // No "esc" keycap in any pill.
    expect(markup).not.toContain(">esc</span>");
    expect(markup).toContain("opacity-100");
  });

  it("puts Take over inside the pill before Stop, and lights it on request", () => {
    const markup = renderToStaticMarkup(
      createElement(AgentControlOverlayFrame, {
        state: {
          title: "Claude Code",
          detail: "Clicking Continue…",
          visible: true,
          mode: "agent",
          takeOver: true,
        },
        stopping: false,
        onStop: () => undefined,
        onTakeOver: () => undefined,
        takeOverLit: true,
      }),
    );
    expect(markup).toMatch(/Take over<\/button>[\s\S]*aria-label="Stop Claude Code"/);
    expect(markup).toContain('title="Take over · click and type yourself"');
    expect(markup).toContain("data-lit");
    expect(markup).toContain("bg-accent-bg");
  });

  it("offers only Stop while an approval waits, with a yellow mark", () => {
    const markup = renderToStaticMarkup(
      createElement(AgentControlOverlayFrame, {
        state: {
          title: "Claude Code",
          detail: "Waiting for approval",
          visible: true,
          mode: "waiting",
        },
        stopping: false,
        onStop: () => undefined,
        onTakeOver: () => undefined,
      }),
    );
    expect(markup).not.toContain("Take over");
    expect(markup).toContain("bg-yellow-text");
    expect(markup).toContain('aria-label="Stop Claude Code"');
  });

  it("offers Resume instead of Stop once the person took over", () => {
    const markup = renderToStaticMarkup(
      createElement(AgentControlOverlayFrame, {
        state: {
          title: "You’re in control",
          detail: "Claude Code is paused",
          visible: true,
          mode: "paused",
          escapeHint: false,
        },
        stopping: false,
        onStop: () => undefined,
        onTakeOver: () => undefined,
        onResume: () => undefined,
      }),
    );
    expect(markup).toContain(">You’re in control</strong>");
    expect(markup).toContain(">Claude Code is paused</span>");
    expect(markup).toContain("Resume</button>");
    expect(markup).not.toContain("Stop</button>");
    expect(markup).not.toContain("Take over");
    expect(markup).not.toContain("aria-keyshortcuts");
  });

  it("fades out while hidden and disables Stop while stopping", () => {
    expect(render(false)).toContain("pointer-events-none opacity-0");
    expect(render(true, true)).toMatch(/<button[^>]*disabled=""/);
  });
});
