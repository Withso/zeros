import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ invoke: vi.fn(), ready: true }));
vi.mock("../../../platform/runtime", () => ({
  nativeInvoke: h.invoke,
  useNativeRuntime: () => ({ ready: h.ready }),
}));
vi.mock("../settings-ui", () => ({
  SettingsRow: (props: { label: string; hint: string; children: React.ReactNode }) =>
    createElement("div", null, props.label, props.hint, props.children),
}));

import { AgentNotificationsSetting } from "../agent-notifications-setting";
import { getAgentNotificationSettings, refreshAgentNotificationSettings, setAgentNotifications } from "../agent-notifications-settings";

const render = () => renderToStaticMarkup(createElement(AgentNotificationsSetting));

it("renders loading, persisted off, denied and retry states with the last good preference", async () => {
  h.ready = false;
  expect(render()).toBe("");
  h.ready = true;
  expect(render()).toContain("Agent notifications");
  expect(render()).toContain('disabled=""');
  expect(render()).toContain("When an agent finishes or needs approval.");

  h.invoke.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("permission read failed"));
  await refreshAgentNotificationSettings();
  expect(render()).toContain('aria-checked="false"');
  expect(render()).not.toContain('disabled=""');
  expect(render()).toContain("Retry");

  h.invoke.mockResolvedValueOnce(true);
  await setAgentNotifications(true);
  expect(render()).toContain('aria-checked="true"');
  expect(render()).toContain("Couldn&#x27;t check macOS notification permission.");
  expect(render()).toContain("Retry");

  h.invoke.mockResolvedValueOnce(true).mockResolvedValueOnce("denied");
  await getAgentNotificationSettings().error?.retry();
  expect(render()).toContain('aria-checked="true"');
  expect(render()).toContain("Off for Zeros in macOS System Settings.");
  expect(render()).toContain("Open System Settings");

  // Asked once, gone from the screen, never answered: nothing arrives either.
  h.invoke.mockResolvedValueOnce(true).mockResolvedValueOnce("authorized");
  await refreshAgentNotificationSettings();
  expect(render()).not.toContain("Open System Settings");
  h.invoke.mockResolvedValueOnce(true).mockResolvedValueOnce("not-determined");
  await refreshAgentNotificationSettings();
  expect(render()).toContain("Off for Zeros in macOS System Settings.");
  expect(render()).toContain("Open System Settings");

  h.invoke.mockRejectedValueOnce(new Error("write failed"));
  await setAgentNotifications(false);
  expect(render()).toContain("Couldn&#x27;t update the agent notifications setting.");
  expect(render()).toContain("Retry");
  expect(render()).toContain('aria-checked="true"');
  h.invoke.mockResolvedValueOnce(false);
  await getAgentNotificationSettings().error?.retry();
  expect(render()).toContain('aria-checked="false"');
});
