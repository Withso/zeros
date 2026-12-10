// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { ComposerConcealedContext, ModelPill } from "../composer-pills";
import { saveAccountModels } from "../account-model-cache";
import type { BridgeRegistryAgent } from "../../../platform/bridge/messages";

const discovery = vi.hoisted(() => vi.fn(async () => ({ models: [
  { value: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
  { value: "gemini-4-neon", label: "Gemini 4 Neon" },
] })));
const owner = vi.hoisted(() => ({ active: null as { id: string; isPersonal: boolean } | null }));
vi.mock("../acp-model-inventory-client", () => ({ loadAcpModelInventory: discovery }));
vi.mock("../../team/team-store", async original => ({
  ...(await original<typeof import("../../team/team-store")>()),
  useActiveOrganization: () => owner.active,
  getActiveOrganizationSnapshot: () => owner.active,
  getActiveOrganizationIdSnapshot: () => owner.active?.id ?? null,
}));

const agents: BridgeRegistryAgent[] = [{
  id: "antigravity", name: "Antigravity", version: "", description: "Antigravity fixture",
  authenticated: true, installed: true, managedAcp: true,
}];

describe("pre-chat ACP catalog entry point", () => {
  it("keeps the discovered label on the cold trigger after persisting the selected model", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    Object.defineProperty(Element.prototype, "scrollIntoView", { value: vi.fn(), configurable: true });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const onChange = vi.fn();
    const discoveryCwd = "/fixture/zeros-antigravity";
    const otherAgent = { ...agents[0], id: "second-acp" };
    type Destination = { cwd?: string; active?: boolean; concealed?: boolean; agentId?: string; overrideValue?: string };
    try {
      function Composer({ cwd = discoveryCwd, active, concealed = false, agentId = "antigravity", overrideValue }: Destination) {
        const [value, setValue] = useState<string | null>(null);
        return createElement(ComposerConcealedContext.Provider, { value: concealed }, createElement(ModelPill, {
          agents: [...agents, otherAgent], agentId, initialize: null, discoveryCwd: cwd, value: overrideValue ?? value, active,
          effort: "low", fast: false,
          onChange(next) { onChange(next); setValue(next); }, onConfigure: vi.fn(),
        }));
      }
      const render = (destination: Destination = {}) => act(async () => root.render(createElement(Composer, destination)));
      const visibleLabel = () => host.querySelector("[data-model-pill-name]")?.textContent?.trim();
      // Antigravity's account list comes from the saved cache; opening the
      // picker never loads it again.
      saveAccountModels("antigravity", "personal", await discovery());
      discovery.mockClear();
      await render();
      expect(discovery).not.toHaveBeenCalled();
      const trigger = host.querySelector<HTMLElement>("[data-model-pill-label]")?.closest("button");
      expect(trigger).toBeTruthy();
      await act(async () => trigger!.click());
      expect(discovery).not.toHaveBeenCalled();

      const input = document.querySelector<HTMLInputElement>('input[placeholder="Search models"]');
      expect(input).toBeTruthy();
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Hydrogen");
        input!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const hydrogen = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
        .find(item => item.textContent?.includes("Gemini 4 Hydrogen"));
      expect(hydrogen).toBeTruthy();
      await act(async () => hydrogen!.click());
      expect(onChange).toHaveBeenCalledExactlyOnceWith("gemini-4-hydrogen");
      expect(visibleLabel()).toBe("Gemini 4 Hydrogen");

      owner.active = { id: "11111111-1111-4111-8111-111111111111", isPersonal: false };
      await render();
      expect(visibleLabel()).toBe("gemini-4-hydrogen");
      owner.active = null;
      await render({ cwd: "/fixture/another-checkout" });
      expect(visibleLabel()).toBe("gemini-4-hydrogen");
      await render({ cwd: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222" });
      expect(visibleLabel()).toBe("gemini-4-hydrogen");
      await render({ agentId: "second-acp" });
      expect(visibleLabel()).toBe("gemini-4-hydrogen");
      await render({ overrideValue: "gemini-4-neon" });
      expect(visibleLabel()).toBe("gemini-4-neon");
      await render({ active: false });
      expect(visibleLabel()).toBe("gemini-4-hydrogen");
      await render({ concealed: true });
      expect(visibleLabel()).toBe("gemini-4-hydrogen");
      await render();
      expect(visibleLabel()).toBe("Gemini 4 Hydrogen");
      expect(discovery).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      host.remove();
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
      owner.active = null;
      vi.unstubAllGlobals();
    }
  });
});
