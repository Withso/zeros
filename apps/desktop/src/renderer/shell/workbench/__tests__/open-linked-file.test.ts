import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReadFileResult } from "@/renderer/platform/files";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { useWorkspaceStore } from "@/renderer/state/store";
import * as fileData from "../../workspace-file-data-cache";
import * as workspaceFiles from "../../workspace-files-cache";
import { useOpenLinkedFileInWorkbench } from "../use-open-file";
import { createFilesTab, defaultScopeFor } from "../tab-model";

const localCwd = "/personal/repo";
const otherCwd = "/organization/repo";
const localTab = createFilesTab("index.md");
const otherTab = createFilesTab("index.md");
const dispatch = vi.fn();
let files = new Map<string, string[]>();
let state: ReturnType<typeof useWorkspaceStore.getState>;

function renderOpenLinkedFile() {
  let open!: ReturnType<typeof useOpenLinkedFileInWorkbench>;
  function LinkHarness() {
    open = useOpenLinkedFileInWorkbench();
    return null;
  }
  renderToStaticMarkup(createElement(LinkHarness));
  return open;
}

beforeEach(() => {
  files = new Map();
  dispatch.mockClear();
  const current = useWorkspaceStore.getState();
  state = {
    ...current,
    activeChatId: null,
    newAgentFolder: localCwd,
    dispatch,
    workbenchByScope: {
      [localCwd]: { ...defaultScopeFor(localCwd), tabs: [localTab], activeId: localTab.id },
      [otherCwd]: { ...defaultScopeFor(otherCwd), tabs: [otherTab], activeId: otherTab.id },
    },
  };
  vi.spyOn(useWorkspaceStore, "getState").mockImplementation(() => state);
  vi.spyOn(workspaceFiles, "peekWorkspaceFiles").mockImplementation((cwd) => files.get(cwd) ?? null);
  vi.spyOn(toast, "error").mockReturnValue("toast-id");
});

afterEach(() => vi.restoreAllMocks());

it("reports a confirmed-missing cold Local link without opening a dead tab", async () => {
  let resolveRead!: (value: ReadFileResult) => void;
  const read = new Promise<ReadFileResult>((resolve) => {
    resolveRead = resolve;
  });
  vi.spyOn(fileData, "loadWorkspaceFileRead").mockReturnValue(read);

  const open = renderOpenLinkedFile();
  open(localCwd, "docs/missing.md");

  expect(dispatch).not.toHaveBeenCalled();
  expect(toast.error).not.toHaveBeenCalled();
  resolveRead({
    kind: "error",
    path: "docs/missing.md",
    bytes: 0,
    error: "file no longer exists on disk",
  });
  await read;

  expect(dispatch).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledWith("missing.md not found");
});

it("keeps a cached Local link synchronous and silent", () => {
  files.set(localCwd, ["README.md"]);
  const read = vi.spyOn(fileData, "loadWorkspaceFileRead");

  renderOpenLinkedFile()(localCwd, "README.md");

  expect(dispatch).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
  expect(toast.error).not.toHaveBeenCalled();
});

it("suppresses a missing-file error after a newer same-workspace link intent", async () => {
  let resolveRead!: (value: ReadFileResult) => void;
  const read = new Promise<ReadFileResult>((resolve) => {
    resolveRead = resolve;
  });
  vi.spyOn(fileData, "loadWorkspaceFileRead").mockReturnValue(read);
  files.set(localCwd, ["README.md"]);

  const open = renderOpenLinkedFile();
  open(localCwd, "docs/missing.md");
  open(localCwd, "README.md");
  expect(dispatch).toHaveBeenCalledOnce();

  resolveRead({
    kind: "error",
    path: "docs/missing.md",
    bytes: 0,
    error: "file no longer exists on disk",
  });
  await read;

  expect(toast.error).not.toHaveBeenCalled();
});

it("suppresses a missing-file error after the user switches workspaces", async () => {
  let resolveRead!: (value: ReadFileResult) => void;
  const read = new Promise<ReadFileResult>((resolve) => {
    resolveRead = resolve;
  });
  vi.spyOn(fileData, "loadWorkspaceFileRead").mockReturnValue(read);

  renderOpenLinkedFile()(localCwd, "docs/missing.md");
  state = { ...state, newAgentFolder: otherCwd };
  resolveRead({
    kind: "error",
    path: "docs/missing.md",
    bytes: 0,
    error: "file no longer exists on disk",
  });
  await read;

  expect(toast.error).not.toHaveBeenCalled();
});

it("suppresses a missing-file error after the originating tab is no longer active", async () => {
  let resolveRead!: (value: ReadFileResult) => void;
  const read = new Promise<ReadFileResult>((resolve) => {
    resolveRead = resolve;
  });
  vi.spyOn(fileData, "loadWorkspaceFileRead").mockReturnValue(read);

  renderOpenLinkedFile()(localCwd, "docs/missing.md");
  const nextTab = createFilesTab("notes.md");
  const localScope = state.workbenchByScope[localCwd]!;
  state = {
    ...state,
    workbenchByScope: {
      ...state.workbenchByScope,
      [localCwd]: {
        ...localScope,
        tabs: [...localScope.tabs, nextTab],
        activeId: nextTab.id,
      },
    },
  };
  resolveRead({
    kind: "error",
    path: "docs/missing.md",
    bytes: 0,
    error: "file no longer exists on disk",
  });
  await read;

  expect(toast.error).not.toHaveBeenCalled();
});

it("does not report an unconfirmed Local read failure as a missing file", async () => {
  const read = vi
    .spyOn(fileData, "loadWorkspaceFileRead")
    .mockRejectedValue(new Error("engine unavailable"));

  renderOpenLinkedFile()(localCwd, "docs/missing.md");
  await expect(read.mock.results[0]?.value).rejects.toThrow("engine unavailable");

  expect(toast.error).not.toHaveBeenCalled();
});
