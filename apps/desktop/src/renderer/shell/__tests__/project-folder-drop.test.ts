// @vitest-environment jsdom
import { act, createElement, useEffect, type DragEvent } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  organization: null as null | { isPersonal: boolean },
  localEverywhere: false,
  droppedPath: vi.fn(async (_file: File): Promise<string | null> => "/code/app"),
}));
vi.mock("../../features/team/team-store", async (original) => ({
  ...(await original<typeof import("../../features/team/team-store")>()),
  useActiveOrganization: () => mocks.organization,
}));
vi.mock("../../features/team/organization-capabilities", async (original) => ({
  ...(await original<typeof import("../../features/team/organization-capabilities")>()),
  localWorkShowsEverywhere: () => mocks.localEverywhere,
}));
vi.mock("../../platform/runtime", async (original) => ({
  ...(await original<typeof import("../../platform/runtime")>()),
  useNativeRuntime: () => ({ ready: true }),
  nativeDroppedFolderPath: mocks.droppedPath,
}));

import { AddProjectFixtureProvider, type AddProjectActions } from "../add-project-provider";
import { droppedFolderFile, useProjectFolderDrop, type ProjectFolderDrop } from "../project-folder-drop";

let root: Root;
let host: HTMLDivElement;
let drop: ProjectFolderDrop;
const openProject = vi.fn();
function Target() {
  const value = useProjectFolderDrop();
  useEffect(() => { drop = value; });
  return null;
}
function render() {
  const actions = { openProject } as unknown as AddProjectActions;
  act(() => root.render(createElement(AddProjectFixtureProvider, { value: actions }, createElement(Target))));
}
beforeEach(() => {
  mocks.organization = null;
  mocks.localEverywhere = false;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
});

const file = (name: string) => new File([""], name);
const item = (name: string, directory: boolean) => ({
  kind: "file", getAsFile: () => file(name), webkitGetAsEntry: () => ({ isDirectory: directory }),
});
const transfer = (...items: ReturnType<typeof item>[]) =>
  ({ types: ["Files"], items, dropEffect: "none" }) as unknown as DataTransfer;
const event = (data: DataTransfer) =>
  ({ dataTransfer: data, preventDefault: vi.fn() }) as unknown as DragEvent<HTMLElement>;

describe("dropping a folder to add a project", () => {
  it("outlines while dragging and adds the dropped folder through Open project", async () => {
    render();
    const data = transfer(item("notes.txt", false), item("app", true));
    act(() => drop.handlers.onDragEnter!(event(data)));
    expect(drop.over).toBe(true);
    await act(async () => drop.handlers.onDrop!(event(data)));
    expect(drop.over).toBe(false);
    expect(mocks.droppedPath).toHaveBeenCalledWith(expect.objectContaining({ name: "app" }));
    expect(openProject).toHaveBeenCalledWith({ path: "/code/app" });
  });

  it("ignores dropped files", async () => {
    render();
    await act(async () => drop.handlers.onDrop!(event(transfer(item("notes.txt", false)))));
    expect(mocks.droppedPath).not.toHaveBeenCalled();
    expect(openProject).not.toHaveBeenCalled();
    expect(droppedFolderFile(transfer(item("a.txt", false)))).toBeNull();
  });

  it("isn't offered under a cloud organization, matching Open project", () => {
    mocks.organization = { isPersonal: false };
    render();
    expect(drop.handlers).toEqual({});
    expect(drop.over).toBe(false);
    // With Local work shown under every owner, Open project adds folders there too.
    mocks.localEverywhere = true;
    render();
    expect(drop.handlers.onDrop).toBeTypeOf("function");
  });
});
