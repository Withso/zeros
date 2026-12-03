// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AdvertisedModel } from "@zeros/protocol/agent-events";
import { openCodeProviders } from "@zeros/protocol/opencode-providers";
import { acceptAgentPreferences, pendingAgentPreferences, registerAgentPreferencesFlush } from "../../../platform/agent-preferences";
import { BridgeContext } from "../../../platform/bridge/use-bridge";
import type { RuntimeClient } from "../../../platform/bridge/ws-client";
import type { Workspace } from "../../../platform/git";
import { providerAuthChanged } from "../../../platform/provider-auth-state";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { getOpenCodeModelSelection, setOpenCodeModelSelection } from "../../agent/opencode-model-selection";
import type { AuthUser } from "../../auth/auth-store";
import { OpenCodeProviderSettings } from "../opencode-provider-settings";

const personal = "local";
const organization = JSON.stringify(["member", "organization"]);
const firstRevision = "10000000-0000-4000-8000-000000000001";
const nextRevision = "10000000-0000-4000-8000-000000000002";
const bigPickle = { value: "opencode/big-pickle", label: "OpenCode / Big Pickle" };
const otherModel = { value: "other/model", label: "Other / Fixture model" };
const discover = vi.fn<() => Promise<{ models: AdvertisedModel[] }>>();
const runtime = vi.fn<() => Promise<{ executable?: string; version?: string }>>();
const request = vi.fn(async (message: { op: string }) => ({
  type: "WORKSPACE_RESPONSE",
  result: message.op === "acp.discoverModels" ? await discover() : await runtime(),
}));
const invoke = vi.fn();
const bridge = {
  status: "connected",
  executionIdentity: { kind: "local" },
  onStatusChange: () => () => {},
  request,
  requestConnected: request,
} as unknown as RuntimeClient;
let root: Root;
let ids: string[];
let revision: string | null;
const context = vi.hoisted(() => ({ workspace: null as Workspace | null, user: null as AuthUser | null }));
vi.mock("../../../state/use-active-workspace", () => ({
  useActiveWorkspace: () => ({ workspace: context.workspace }),
}));
vi.mock("../../auth/auth-store", async original => ({
  ...await original<typeof import("../../auth/auth-store")>(),
  getStoredAuthUser: () => context.user,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

beforeEach(() => {
  document.body.replaceChildren();
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  localStorage.clear();
  ids = [];
  revision = null;
  context.workspace = null;
  context.user = null;
  request.mockClear();
  discover.mockReset().mockResolvedValue({ models: [bigPickle] });
  runtime.mockReset().mockResolvedValue({});
  invoke.mockReset().mockImplementation(async (_command: string, args: Record<string, unknown>) => {
    if (args.action === "save") {
      ids = args.value === null ? [] : [String(args.id)];
      revision = args.value === null ? nextRevision : firstRevision;
    }
    return { ids, revision };
  });
  vi.stubGlobal("__ZEROS_NATIVE__", { invoke, on: () => () => {} });
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function draw(owner = personal, surfaceActive = true, runtime = bridge) {
  return act(async () => root.render(createElement(
    BridgeContext.Provider,
    { value: runtime },
    createElement(TooltipProvider, null, createElement(OpenCodeProviderSettings, {
      key: owner, owner, surfaceActive,
    })),
  )));
}

function button(name: string) {
  const element = [...document.querySelectorAll("button")].find(
    (candidate) => (candidate.getAttribute("aria-label") ?? candidate.textContent?.trim()) === name,
  );
  if (!element) throw new Error(`Missing button ${name}`);
  return element;
}

function click(name: string) {
  return act(async () => button(name).click());
}

function enter(selector: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(selector);
  if (!input) throw new Error(`Missing input ${selector}`);
  return act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function pendingModels() {
  let finish!: (result: { models: AdvertisedModel[] }) => void;
  discover.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  return (models: AdvertisedModel[]) => act(async () => finish({ models }));
}

it("lists the pinned providers and only sends secret values through deliberate writes", async () => {
  await draw();
  expect(document.body.textContent).toContain("0 configured");
  expect(discover).not.toHaveBeenCalled();

  await click("Add your first provider");
  await click(`View all providers (${openCodeProviders.length})`);
  await enter('input[type="search"]', "OpenAI");
  await click("OpenAI");
  const fixture = "fixture-key-value";
  await enter('input[type="password"]', fixture);
  await click("Save key");
  expect(invoke).toHaveBeenCalledWith("opencode_provider_keys", {
    action: "save", id: "OPENAI_API_KEY", value: fixture,
  });
  expect(document.body.textContent).toContain("1 configured");
  expect(document.body.textContent).not.toContain(fixture);

  await click("Manage providers");
  await click("OpenAI");
  expect(document.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("");
  await click("Remove key");
  expect(document.body.textContent).toContain("Remove the API key for OpenAI?");
  await click("Remove key");
  expect(invoke).toHaveBeenLastCalledWith("opencode_provider_keys", {
    action: "save", id: "OPENAI_API_KEY", value: null,
  });
  expect(document.body.textContent).toContain("0 configured");
});

it("opens Local model discovery on demand and saves exact IDs for the picker", async () => {
  context.workspace = { id: "ws_legacy", path: "/fixture/legacy", organizationId: "organization" } as Workspace;
  await draw(organization);
  expect(discover).not.toHaveBeenCalled();
  const finish = pendingModels();
  await click("Configure");
  expect(request).toHaveBeenCalledWith(
    { type: "WORKSPACE_REQUEST", op: "acp.discoverModels",
      params: { agentId: "opencode", owner: "organization", workspaceId: "ws_legacy" } },
    expect.any(Number),
  );
  expect(document.querySelector('[aria-label="Models"]')?.getAttribute("aria-busy")).toBe("true");
  await finish([bigPickle, otherModel]);
  expect(document.body.textContent).toContain("Personal");
  await enter('input[type="search"]', "Fixture model");
  const choice = document.querySelector<HTMLInputElement>('[role="dialog"] input[type="checkbox"]');
  expect(choice).toBeTruthy();
  await act(async () => choice!.click());
  await click("Save models");
  expect(getOpenCodeModelSelection(organization)).toEqual([bigPickle.value, otherModel.value]);
  expect(getOpenCodeModelSelection(personal)).toEqual([bigPickle.value]);
  expect(document.body.textContent).toContain("2 selected");
  await click("Configure");
  expect(document.body.textContent).toContain(otherModel.label);
  expect(discover).toHaveBeenCalledOnce();
});

it("restores the organization selection before its account response", async () => {
  context.workspace = { id: "ws_cold", path: "/fixture/cold", organizationId: "organization" } as Workspace;
  context.user = { accountId: "member", sub: "workos-member", provider: "workos", email: "member@example.test", name: null };
  expect(setOpenCodeModelSelection(organization, [otherModel.value], [otherModel])).toBe(true);
  discover.mockResolvedValue({ models: [bigPickle, otherModel] });
  await draw(JSON.stringify(["pending", "organization"]));
  await click("Configure");
  const checked = document.querySelector('[role="dialog"] input:checked');
  expect(checked?.closest("label")?.textContent?.trim()).toBe(otherModel.label);
});

it("isolates owner switches and rediscoveries after an opaque credential revision changes", async () => {
  const previous = { value: "p/previous", label: "Personal / Previous model" };
  const next = { value: "p/next", label: "Personal / New model" };
  const ownerA = JSON.stringify(["member", "owner-a"]);
  const ownerB = JSON.stringify(["member", "owner-b"]);
  const workspaceA = { id: "ws_a", path: "/fixture/a", organizationId: "owner-a" } as Workspace;
  context.workspace = workspaceA;
  await draw(ownerA);
  const finishA = pendingModels();
  await click("Configure");
  expect(discover).toHaveBeenCalledTimes(1);

  await draw(ownerB);
  discover.mockResolvedValueOnce({ models: [otherModel] });
  await click("Configure");
  expect(request).toHaveBeenCalledWith(
    { type: "WORKSPACE_REQUEST", op: "acp.discoverModels", params: { agentId: "opencode", owner: ownerB } },
    expect.any(Number),
  );
  await finishA([previous]);
  expect(document.body.textContent).toContain(otherModel.label);
  expect(document.body.textContent).not.toContain(previous.label);

  await draw(ownerA);
  await click("Configure");
  expect(document.body.textContent).toContain(previous.label);
  expect(discover).toHaveBeenCalledTimes(2);

  const finishNext = pendingModels();
  revision = nextRevision;
  await act(async () => providerAuthChanged());
  expect(discover).toHaveBeenCalledTimes(3);
  expect(document.querySelector('[aria-label="Models"]')?.getAttribute("aria-busy")).toBe("true");
  expect(document.body.textContent).not.toContain(previous.label);
  await finishNext([next]);
  expect(document.body.textContent).toContain(next.label);
});

it("stays inert while hidden and excludes Cloud runtimes", async () => {
  await draw(personal, false);
  expect(invoke).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
  const cloud = { ...bridge, executionIdentity: { kind: "cloud" } } as unknown as RuntimeClient;
  await draw(organization, true, cloud);
  expect(document.body.textContent).not.toContain("OpenCode");
  expect(invoke).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it("probes Advanced through the Local engine and acknowledges executable preferences", async () => {
  const owner = JSON.stringify(["member", "advanced"]);
  const executable = "/fixture/bin/opencode";
  const flush = vi.fn(async () => {
    acceptAgentPreferences({}, pendingAgentPreferences());
  });
  const stop = registerAgentPreferencesFlush(flush);
  try {
    await draw(owner);
    expect(button("Open in Finder").disabled).toBe(true);
    await enter("input", executable);
    runtime.mockResolvedValue({ executable, version: "2.4.4" });
    await click("Save path");
    expect(flush).toHaveBeenCalled();
    expect(document.body.textContent).toContain("Installed 2.4.4");
    await click("Refresh");
    expect(request).toHaveBeenLastCalledWith(
      { type: "WORKSPACE_REQUEST", op: "acp.runtime", params: { agentId: "opencode", action: "refresh", owner } },
      expect.any(Number),
    );
    await click("Open in Finder");
    expect(invoke).toHaveBeenLastCalledWith("reveal_in_finder", { path: executable });
    runtime.mockResolvedValue({ executable });
    await click("Configure");
    expect(document.body.textContent).toContain("Installed 2.4.4");
    await click("Cancel");
    await enter("input", "");
    await click("Save path");
  } finally {
    stop();
  }
});
