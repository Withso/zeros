// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import type { QuestionRequest } from "../../../platform/bridge/agent-events";
import { QuestionCard } from "../question-card";

describe("one-click MCP approval card", () => {
  function browserRequest(): QuestionRequest {
    return {
      sessionId: "session-a" as never,
      questionId: "approval-a",
      nativeRequestId: "native-a",
      source: "native_rpc",
      blocking: true,
      allowDecline: true,
      questions: [
        {
          id: "__zeros_confirm__",
          prompt:
            "Browser use is requesting permission.\n\nAllow Browser use to access https://www.apple.com?\n\nTool: Access browser origin",
          header: "Browser use",
          presentation: "one_click_approval",
          approvalKind: "browser_origin",
          approvalTarget: "https://www.apple.com",
          approvalPrompt: "Allow Browser use to access https://www.apple.com?",
          multiSelect: false,
          options: [
            { id: "accept", label: "Allow" },
            { id: "accept_always", label: "Always allow" },
          ],
          allowOther: false,
        },
      ],
    };
  }

  it("renders direct approval actions instead of option selection plus submit", () => {
    const request = browserRequest();
    const html = renderToStaticMarkup(
      createElement(QuestionCard, { request, onRespond: () => {} }),
    );

    expect(html).toContain(
      "Allow Browser use to access https://www.apple.com?",
    );
    expect(html).toContain("Allow for all sites");
    expect(html).toContain("Deny");
    expect(html).toContain("Allow once");
    expect(html).not.toContain(">Cancel<");
    expect(html).not.toContain(">Decline<");
    expect(html).not.toContain('aria-label="Submit answer"');
  });

  it("shows what a connected tool is called with, above the answers", () => {
    const request = browserRequest();
    request.questions[0] = {
      ...request.questions[0], header: "Issues", approvalKind: "tool", approvalTarget: undefined,
      approvalPrompt: "Allow Issues to run tool \"Create issue\"?",
      approvalArguments: [
        { name: "issue\n title", value: "The invoice test fails in Lisbon" }, { name: "team", value: "ledger" }, { name: "priority", value: 2 },
        { name: "settings", value: { toString: "off" } },
        ...Array.from({ length: 9 }, (_, index) => ({ name: `note${index}`, value: `line ${index}` })),
      ],
      approvalArgumentsLeft: 30,
    };
    const { host } = mount(request);
    const values = host.querySelector("[data-permission-arguments]");
    expect(values?.querySelector("pre")?.textContent?.split("\n")).toEqual([
      'issue title: "The invoice test fails in Lisbon"', "team: ledger · priority: 2", 'settings: {"toString":"off"}',
      ...Array.from({ length: 5 }, (_, index) => `note${index}: "line ${index}"`),
    ]);
    // Outside the part that scrolls, so it's never below its edge.
    expect(values?.lastElementChild?.textContent).toBe("… 34 more");
    expect(values!.compareDocumentPosition(host.querySelector("button")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(mount().host.querySelector("[data-permission-arguments]")).toBeNull();
  });

  function mount(request = browserRequest()) {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const onRespond = vi.fn();
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    act(() => root.render(createElement(QuestionCard, { request, onRespond })));
    now.mockReturnValue(1_000);
    onTestFinished(() => {
      act(() => root.unmount());
      host.remove();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });
    const button = (label: string) => [...host.querySelectorAll("button")].find(item => item.textContent === label)!;
    return { button, onRespond, now, host };
  }

  function enter(target: HTMLElement, init: KeyboardEventInit = {}) {
    target.focus();
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });
    act(() => {
      // jsdom does not click on plain Enter. Modified Enter may leave the button idle.
      if (target.dispatchEvent(event) && !init.metaKey && !init.ctrlKey && target instanceof HTMLButtonElement) target.click();
    });
  }

  it("declines on focused Deny and never applies a broader shortcut", () => {
    const { button, onRespond } = mount();
    const deny = button("Deny");
    enter(deny, { metaKey: true });
    enter(deny, { ctrlKey: true });
    expect(onRespond).not.toHaveBeenCalled();
    enter(deny);
    expect(onRespond.mock.calls).toEqual([[{ outcome: { outcome: "declined" } }]]);
  });

  it("only activates a connected tool in the armed, focused pane", () => {
    const request = browserRequest();
    request.questions[0] = { ...request.questions[0], approvalKind: "tool" };
    const { button, onRespond, now, host } = mount(request);
    const always = button("Always allow");
    host.dataset.paneRoot = "";
    host.dataset.paneFocused = "true";
    now.mockReturnValue(100);
    enter(always);
    expect(onRespond).not.toHaveBeenCalled();
    now.mockReturnValue(1_000);
    host.dataset.paneFocused = "false";
    enter(always);
    expect(onRespond).not.toHaveBeenCalled();
    host.dataset.paneFocused = "true";
    enter(button("Deny"));
    expect(onRespond.mock.calls).toEqual([[{ outcome: { outcome: "declined" } }]]);
  });

  it.each([
    ["Allow for all sites", "accept_always"],
    [null, "accept"],
  ])("uses the right scope with focus on %s and ignores held Enter", (label, optionId) => {
    const { button, onRespond } = mount();
    const target = label ? button(label) : document.body;
    enter(target, { repeat: true });
    expect(onRespond).not.toHaveBeenCalled();
    enter(target);
    expect(onRespond.mock.calls).toEqual([[{ outcome: {
      outcome: "answered", answers: [{ questionId: "__zeros_confirm__", selectedOptionIds: [optionId] }],
    } }]]);
  });
});
