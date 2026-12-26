// @vitest-environment jsdom
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setFollowUpBehavior } from "../follow-up-behavior";
import { FollowUpBehaviorSetting } from "../follow-up-behavior-setting";
import { setSendKey } from "../send-key";
import { SendKeySetting } from "../send-key-setting";

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("navigator", { platform: "MacIntel" });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root.render(createElement(Fragment, null, createElement(SendKeySetting), createElement(FollowUpBehaviorSetting))));
});
afterEach(() => {
  act(() => { setSendKey("enter"); setFollowUpBehavior("queue"); root.unmount(); });
  host.remove();
  vi.unstubAllGlobals();
});

it("says what both keys do, and where the other way to send went", () => {
  expect(host.textContent).toContain("↵ sends. ⇧↵ adds a line.");
  expect(host.textContent).toContain("Queue, or steer mid-turn with ⌘↵.");
  act(() => setSendKey("mod-enter"));
  expect(host.textContent).toContain("↵ adds a line. ⌘↵ sends.");
  expect(host.textContent).toContain("Queue, or steer from the queued message.");
  act(() => setFollowUpBehavior("steer"));
  expect(host.textContent).toContain("Steer mid-turn, or queue with the Send button.");
  act(() => setSendKey("enter"));
  expect(host.textContent).toContain("Steer mid-turn, or queue with ⌘↵.");
});
