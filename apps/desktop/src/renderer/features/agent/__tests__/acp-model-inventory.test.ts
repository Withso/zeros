// @vitest-environment jsdom
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAcpModelInventory } from "../use-acp-model-inventory";

type Props = Parameters<typeof useAcpModelInventory>[0];
type Inventory = Awaited<ReturnType<Props["load"]>>;
type ViewState = ReturnType<typeof useAcpModelInventory>;

function inventory(value: string): Inventory {
  return { models: [{ value, label: value }], selectedModelIds: [value] };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe("ACP model inventory", () => {
  let root: Root;
  let state: ViewState;

  function Probe(props: Props) {
    state = useAcpModelInventory(props);
    return null;
  }

  async function render(props: Props, shared = false) {
    await act(async () => root.render(createElement(Fragment, null,
      createElement(Probe, { ...props, key: "one" }),
      shared && createElement(Probe, { ...props, key: "two" }),
    )));
  }

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    root = createRoot(document.createElement("div"));
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  it("shares a Local inventory read and isolates it from cloud and a different Local owner", async () => {
    const personal = deferred<Inventory>();
    const organization = inventory("gemini-4-neon");
    const load = vi.fn<Props["load"]>().mockReturnValueOnce(personal.promise).mockResolvedValue(organization);
    const base = { active: true, agentId: "antigravity", owner: "personal", workspaceId: "workspace-a", placement: "local", load } as const;
    await render(base, true);
    expect(load).toHaveBeenCalledExactlyOnceWith({ agentId: "antigravity", owner: "personal", workspaceId: "workspace-a" });
    expect(state).toMatchObject({ models: undefined, loading: true, error: null });
    const retryPersonal = state.retry;

    await render({ ...base, placement: "cloud" });
    await act(async () => { await state.retry(); });
    expect(state).toMatchObject({ models: undefined, selectedModelIds: undefined, loading: false, error: null });
    expect(load).toHaveBeenCalledOnce();

    await render({ ...base, owner: "organization", workspaceId: "workspace-b" });
    expect(load).toHaveBeenLastCalledWith({ agentId: "antigravity", owner: "organization", workspaceId: "workspace-b" });
    const personalInventory = inventory("gemini-4-hydrogen");
    await act(async () => { personal.resolve(personalInventory); await retryPersonal(); });
    expect(state.models).toBe(organization.models);
    expect(state.selectedModelIds).toBe(organization.selectedModelIds);

    await render(base);
    expect(state.models).toBe(personalInventory.models);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it.each([
    { owner: "other-owner" },
    { workspaceId: "other-workspace" },
    { agentId: "opencode" },
    { selectionRevision: 2 },
  ])("fences a late inventory after %j changes", async change => {
    const old = deferred<Inventory>();
    const replacement = inventory("current-model");
    const load = vi.fn<Props["load"]>().mockReturnValueOnce(old.promise).mockResolvedValue(replacement);
    const base = { active: true, agentId: "antigravity", owner: `owner-${JSON.stringify(change)}`, workspaceId: "workspace", placement: "local", selectionRevision: 1, load } as const;
    await render(base);
    expect(state.loading).toBe(true);
    await render({ ...base, ...change });
    await act(async () => { old.resolve(inventory("retired-model")); });
    expect(load).toHaveBeenCalledTimes(2);
    expect(state.models).toBe(replacement.models);
    expect(state.selectedModelIds).toBe(replacement.selectedModelIds);
  });

  it("retains the confirmed list during a forced retry and on failure", async () => {
    const prior = inventory("confirmed-model");
    const refresh = deferred<Inventory>();
    const load = vi.fn<Props["load"]>().mockResolvedValueOnce(prior).mockReturnValueOnce(refresh.promise);
    await render({ active: true, agentId: "antigravity", owner: "retry-owner", placement: "local", load });

    let retry!: ReturnType<ViewState["retry"]>;
    await act(async () => { retry = state.retry(); });
    expect(load).toHaveBeenLastCalledWith({ agentId: "antigravity", owner: "retry-owner", force: true });
    expect(state.models).toBe(prior.models);
    expect(state.loading).toBe(false);
    const error = new Error("Discovery unavailable");
    await act(async () => { refresh.reject(error); await retry; });
    expect(state.models).toBe(prior.models);
    expect(state.error).toBe(error);
  });

  it("never loads from an inactive picker", async () => {
    const load = vi.fn<Props["load"]>();
    await render({ active: false, agentId: "antigravity", owner: "inactive-owner", placement: "local", load });
    await act(async () => { await state.retry(); });
    expect(state).toMatchObject({ models: undefined, selectedModelIds: undefined, loading: false, error: null });
    expect(load).not.toHaveBeenCalled();
  });
});
