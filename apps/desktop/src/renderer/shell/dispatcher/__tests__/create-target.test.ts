// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { CloudProject } from "../../../platform/cloud-github-levels";
import { cloudCreateRequest } from "../cloud-create-request";
import { CreateTargetPicker } from "../create-target-picker";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const org = { id: "11111111-1111-4111-8111-111111111111" };
const repository = { owner: "acme", repo: "web" };
const several = { id: "88888888-8888-4888-8888-888888888881", repositories: [{ repository: "acme/web" }, { repository: "acme/api" }] } as unknown as CloudProject;

describe("Create's Merge into, in a cloud request", () => {
  it("starts a fresh branch from the target when no source is picked", () => {
    expect(cloudCreateRequest({ organization: org, repository, baseBranch: null, targetBranch: "release" }))
      .toEqual({ organizationId: org.id, repository: { owner: "acme", name: "web" }, baseBranch: "release" });
  });

  it("continues a picked branch into the target", () => {
    expect(cloudCreateRequest({ organization: org, repository, baseBranch: "fix/login", targetBranch: "release" }))
      .toEqual({ organizationId: org.id, repository: { owner: "acme", name: "web" }, sourceBranch: "fix/login", baseBranch: "release" });
  });

  it("has no single target for a project of several repositories", () => {
    expect(cloudCreateRequest({ organization: org, repository, baseBranch: null, targetBranch: "release", project: several }))
      .toEqual({ organizationId: org.id, repository: { owner: "acme", name: "web" }, projectId: several.id, severalRepositories: true });
  });
});

describe("Create's Merge into picker", () => {
  let root: Root | null = null, host: HTMLDivElement | null = null;
  beforeAll(() => {
    globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
    Element.prototype.scrollIntoView ??= () => {};
  });
  afterEach(() => { act(() => root?.unmount()); host?.remove(); root = host = null; });
  const render = (props: Partial<Parameters<typeof CreateTargetPicker>[0]> = {}) => {
    const onChange = vi.fn();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(createElement(CreateTargetPicker, {
      branches: ["main", "release"], fallback: "main", value: null, onChange, loading: false, active: true, disabled: false, ...props })));
    const trigger = document.querySelector<HTMLButtonElement>("[data-create-target-trigger]")!;
    return { onChange, trigger };
  };
  const choose = async (trigger: HTMLButtonElement, name: string) => {
    await act(async () => { trigger.click(); });
    const item = [...document.querySelectorAll<HTMLElement>('[cmdk-item]')].find(node => node.textContent === name)!;
    await act(async () => { item.click(); });
  };

  it("shows the default until a target is chosen", () => {
    expect(render().trigger.getAttribute("aria-label")).toBe("Merge into main");
    act(() => root!.unmount()); host!.remove();
    expect(render({ value: "release" }).trigger.textContent).toBe("Merge intorelease");
  });

  it("chooses a branch, and choosing the default again clears the choice", async () => {
    const picked = render();
    await choose(picked.trigger, "release");
    expect(picked.onChange).toHaveBeenLastCalledWith("release");
    act(() => root!.unmount()); host!.remove();
    const back = render({ value: "release" });
    await choose(back.trigger, "main");
    expect(back.onChange).toHaveBeenLastCalledWith(null);
  });
});
