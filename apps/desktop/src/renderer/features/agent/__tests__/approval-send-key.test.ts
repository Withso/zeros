// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PermissionCard } from "../permission-card";
import { QuestionCard } from "../question-card";
import { setSendKey } from "../../settings/send-key";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import type { QuestionRequest, RequestPermissionRequest } from "../../../platform/bridge/agent-events";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let host: HTMLDivElement;
let root: Root;
let now: ReturnType<typeof vi.spyOn>;
const onRespond = vi.fn(), onRecordPolicy = vi.fn();

beforeEach(() => {
  now = vi.spyOn(performance, "now").mockReturnValue(0);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); setSendKey("enter"); });
  host.remove();
  vi.restoreAllMocks();
  onRespond.mockReset();
  onRecordPolicy.mockReset();
});

const show = (card: ReactElement) => act(async () => {
  now.mockReturnValue(0);
  root.render(createElement(TooltipProvider, null, card));
});
const press = (init: KeyboardEventInit = {}) => act(async () => {
  now.mockReturnValue(10_000);
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }));
});
const button = (name: string) => [...host.querySelectorAll("button")].find((item) => item.textContent?.startsWith(name))!;

const permission = (more: object = {}) => createElement(PermissionCard, {
  request: {
    sessionId: "s",
    toolCall: { toolCallId: "t", title: "Run tests", kind: "execute", status: "pending", rawInput: {} },
    options: [
      { optionId: "once", name: "Allow once", kind: "allow_once" },
      { optionId: "chat", name: "Allow for this chat", kind: "allow_always" },
      { optionId: "project", name: "Allow for this project", kind: "allow_always_project" },
      { optionId: "no", name: "Deny", kind: "reject_once" },
    ],
    ...more,
  } as unknown as RequestPermissionRequest,
  onRespond, onRecordPolicy, chatId: "c", cwd: null,
});
const picked = (optionId: string) => ({ outcome: { outcome: "selected", optionId } });

const site = createElement(QuestionCard, {
  request: {
    sessionId: "s", questionId: "q", nativeRequestId: "n", source: "native_rpc", blocking: true, allowDecline: true,
    questions: [{
      id: "a", prompt: "Allow this site?", presentation: "one_click_approval", approvalKind: "browser_origin", multiSelect: false, allowOther: false,
      options: [{ id: "accept", label: "Allow" }, { id: "accept_always", label: "Always allow" }],
    }],
  } as unknown as QuestionRequest,
  onRespond,
});
const answered = (id: string) => ({ outcome: { outcome: "answered", answers: [{ questionId: "a", selectedOptionIds: [id] }] } });

describe("while Command-Enter sends messages", () => {
  it.each([{ metaKey: true }, { ctrlKey: true }])("grants nothing lasting on a permission card with %o", async (keys) => {
    setSendKey("mod-enter");
    await show(permission());
    await press(keys);
    expect(onRespond).not.toHaveBeenCalled();
    expect(onRecordPolicy).not.toHaveBeenCalled();
    await press();
    expect(onRespond).toHaveBeenCalledExactlyOnceWith(picked("once"));
  });

  it.each([{ metaKey: true }, { ctrlKey: true }])("grants nothing lasting on a site's card with %o", async (keys) => {
    setSendKey("mod-enter");
    await show(site);
    await press(keys);
    expect(onRespond).not.toHaveBeenCalled();
    await press();
    expect(onRespond).toHaveBeenCalledExactlyOnceWith(answered("accept"));
  });

  it("offers the lasting choice without a key, and takes it with a click", async () => {
    await show(permission());
    expect(button("Allow for this chat").textContent).toContain("⌘↵");
    await act(async () => setSendKey("mod-enter"));
    expect(button("Allow for this chat").textContent).not.toContain("↵");
    expect(button("Allow for this project").textContent).toContain("⇧⌘↵");
    now.mockReturnValue(1_000);
    await act(async () => button("Allow for this chat").click());
    expect(onRespond).toHaveBeenCalledExactlyOnceWith(picked("chat"));
  });

  it("names no key on a connected tool's card either", async () => {
    await show(permission({ mcpTool: { server: "docs", tool: "write", readOnly: false } }));
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
      button("Allow for this chat").focus();
    });
    const tooltip = () => document.querySelector("[role=tooltip]")?.textContent;
    expect(tooltip()).toContain("↵");
    await act(async () => setSendKey("mod-enter"));
    expect(tooltip()).toBe("Always allow");
  });

  it("drops the key from the provider's own choices too", async () => {
    setSendKey("mod-enter");
    await show(permission({ useOptionNames: true }));
    expect(button("Allow for this chat").textContent).toBe("Allow for this chat");
    expect(button("Allow once").textContent).toContain("↵");
  });
});

it("still takes the lasting choice with Command-Enter while Enter sends", async () => {
  await show(permission());
  await press({ metaKey: true });
  expect(onRespond).toHaveBeenCalledExactlyOnceWith(picked("chat"));
  onRespond.mockReset();
  await show(site);
  await press({ ctrlKey: true });
  expect(onRespond).toHaveBeenCalledExactlyOnceWith(answered("accept_always"));
});
