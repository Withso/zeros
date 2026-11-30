// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudWorkspaceDocument } from "../../platform/cloud-workspaces";
import { gitListBranches, gitRenameBranch, workspaceInspectFolder } from "../../platform/git";
import { TooltipProvider } from "../../shared/ui/primitives";
import { inputVariants } from "../../shared/ui/primitives/input";
import { CloudWorkspaceDetailsCard } from "../conversation/cloud-workspace-details";
import { LocalWorkspaceDetailsCard } from "../conversation/local-workspace-details";
import { renameCheckedOutBranch, useCheckedOutBranch, WorkspaceBranchLabel } from "../conversation/workspace-branch-label";

const toastError = vi.hoisted(() => vi.fn());
vi.mock("../../shared/ui/primitives/elements", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../shared/ui/primitives/elements")>(),
  toast: { error: toastError },
}));
vi.mock("../../platform/git", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../platform/git")>(),
  gitListBranches: vi.fn(), gitRenameBranch: vi.fn(), workspaceInspectFolder: vi.fn(),
}));

const cloud = {
  name: "w-7", status: "ready", createdAt: "2026-11-01T00:00:00Z",
  repository: { forge: "github.com", owner: "example", name: "repo", revision: "refs/heads/main" },
  capabilities: { canWrite: true, canManage: true, canStart: true, startUnavailableReason: null },
} as CloudWorkspaceDocument;

const rememberedBranch = "dev/fix-login";
const detachedDetails = { branch: rememberedBranch, checkedOutBranch: null };
const onRename = vi.fn(async (_name: string) => {});
const onRenameBranch = vi.fn(async (_name: string) => {});
const placements = ["Local", "Cloud"] as const;
const indicNames = [
  "लॉगिन सुधार", "লগইন ঠিক", "உள்நுழைவு", "లాగిన్", "ಲಾಗಿನ್", "ലോഗിൻ", "લૉગિન", "ਲੌਗਇਨ", "ଲଗଇନ",
  "അവന്\u200D", "উদ্\u200Cযাপন", "क्\u200Dषमा", "සිංහල ශ‍්‍රී",
];

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  toastError.mockClear();
  onRename.mockClear();
  onRenameBranch.mockClear();
  vi.mocked(gitListBranches).mockReset();
  vi.mocked(gitRenameBranch).mockReset();
  vi.mocked(workspaceInspectFolder).mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function render(placement: typeof placements[number], detached = false, title = "Sign in") {
  const details = detached ? detachedDetails : { branch: rememberedBranch, checkedOutBranch: rememberedBranch };
  const rename = { onRename, onRenameBranch };
  const card = placement === "Local"
    ? createElement(LocalWorkspaceDetailsCard, { name: "w-7", title, folder: "/fixture", ...details, ...rename })
    : createElement(CloudWorkspaceDetailsCard, { workspace: cloud, title, statusLabel: "Running",
      resources: null, changing: false, onChange: () => {}, ...details, ...rename });
  act(() => root.render(createElement(TooltipProvider, { children: card })));
}

function edit() {
  const trigger = host.querySelector<HTMLButtonElement>('[aria-label="Rename workspace"]');
  expect(trigger).not.toBeNull();
  act(() => trigger!.click());
  const input = host.querySelector<HTMLInputElement>('input[aria-label="Workspace name"]');
  expect(input).not.toBeNull();
  return input!;
}

it("uses the shared 20px inline size in both rename editors", () => {
  expect(inputVariants({ size: "inline", appearance: "inline" }).split(" ")).toContain("h-5");
  render("Local");
  expect(edit().classList.contains("h-5")).toBe(true);
  render("Cloud");
  const branch = host.querySelector<HTMLButtonElement>('[aria-label="Rename branch"]');
  expect(branch).not.toBeNull();
  act(() => branch!.click());
  expect(host.querySelector('input[aria-label="Branch name"]')?.classList.contains("h-5")).toBe(true);
});

function type(input: HTMLInputElement, text: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function enter(input: HTMLInputElement, options?: KeyboardEventInit, type = "keydown") {
  input.dispatchEvent(new KeyboardEvent(type, { key: "Enter", code: "Enter", bubbles: true, cancelable: true, ...options }));
}

async function confirmComposition(input: HTMLInputElement) {
  await act(async () => {
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    enter(input, { isComposing: true });
    input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    enter(input, undefined, "keyup");
    enter(input);
    enter(input, undefined, "keyup");
  });
  expect(input.isConnected).toBe(true);
}

describe.each(placements)("%s workspace header rename", (placement) => {
  it("waits for composition to finish and sends only the display title", async () => {
    render(placement);
    const input = edit();
    type(input, "로그인");
    await confirmComposition(input);
    expect(onRename).not.toHaveBeenCalled();
    expect(input.isConnected).toBe(true);
    await act(async () => { enter(input); });
    expect(onRename.mock.calls).toEqual([["로그인"]]);
    expect(onRenameBranch).not.toHaveBeenCalled();
    expect(host.textContent).toContain(rememberedBranch);
  });

  it("ignores Chromium's replay of the physical Enter that ended composition", async () => {
    render(placement);
    const input = edit();
    type(input, "로그인");
    function dispatchEnter(type: "keydown" | "keyup", timeStamp: number, isComposing = false) {
      const key = new KeyboardEvent(type, {
        key: "Enter", code: "Enter", bubbles: true, cancelable: true, isComposing,
        keyCode: isComposing ? 229 : 13,
      } as KeyboardEventInit);
      Object.defineProperty(key, "timeStamp", { value: timeStamp });
      input.dispatchEvent(key);
    }
    await act(async () => {
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      dispatchEnter("keydown", 100, true);
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      dispatchEnter("keyup", 100);
      dispatchEnter("keydown", 101);
      dispatchEnter("keyup", 100.1);
    });
    expect(onRename).not.toHaveBeenCalled();
    expect(input.isConnected).toBe(true);
    await act(async () => dispatchEnter("keydown", 350));
    expect(onRename.mock.calls).toEqual([["로그인"]]);
  });

  it.each(indicNames)("handles Indic composition in both editors for %s", async name => {
    render(placement);
    const title = edit();
    type(title, name.normalize("NFD"));
    await confirmComposition(title);
    expect(onRename).not.toHaveBeenCalled();
    await act(async () => enter(title));
    expect(onRename).toHaveBeenCalledExactlyOnceWith(name.normalize("NFC"));

    act(() => host.querySelector<HTMLButtonElement>('[aria-label="Rename branch"]')!.click());
    const branch = host.querySelector<HTMLInputElement>('[aria-label="Branch name"]')!;
    type(branch, name);
    await confirmComposition(branch);
    expect(onRenameBranch).not.toHaveBeenCalled();
    expect(branch.value).toBe(name);
    await act(async () => enter(branch));
    expect(onRenameBranch).toHaveBeenCalledExactlyOnceWith(name);
  });

  it("rejects a pasted line break before the input can strip it", () => {
    render(placement);
    const input = edit();
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { getData: () => "sign\nin" } });
    act(() => input.dispatchEvent(paste));
    expect(paste.defaultPrevented).toBe(true);
    expect(onRename).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledExactlyOnceWith("Couldn't rename workspace", {
      description: "Names can't contain line breaks or invisible characters.",
    });
  });

  it("rejects a title made entirely of invisible characters", async () => {
    render(placement);
    const input = edit();
    type(input, " \u200C\u200D\uFE0F ");
    await act(async () => enter(input));
    expect(onRename).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledExactlyOnceWith("Couldn't rename workspace", {
      description: "Names can't contain line breaks or invisible characters.",
    });
  });

  it("closes on an NFC-equivalent legacy title without validating or saving it", async () => {
    const legacyTitle = "Café\u200B";
    render(placement, false, legacyTitle);
    const input = edit();
    type(input, legacyTitle.normalize("NFD"));
    await act(async () => enter(input));
    expect(input.isConnected).toBe(false);
    expect(onRename).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });

  it.each(["גרסה \u200E12\u200F", "التحديث \u200E\u061C12\u200F", "ᠮᠣᠩᠭᠣᠯ\u180Eᠠ"])
    ("allows pasting and saving title %s with language marks", async name => {
      render(placement);
      const input = edit();
      const paste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(paste, "clipboardData", { value: { getData: () => name } });
      act(() => input.dispatchEvent(paste));
      expect(paste.defaultPrevented).toBe(false);
      type(input, name);
      await act(async () => enter(input));
      expect(onRename).toHaveBeenCalledExactlyOnceWith(name);
      expect(toastError).not.toHaveBeenCalled();
    });

  it("explains why the remembered branch has no rename action when detached", () => {
    render(placement, true);
    const branch = host.querySelector('[aria-label*="Not on a branch. Check out a branch to rename it."]');
    expect(branch?.textContent).toBe(rememberedBranch);
    expect(branch?.tagName).toBe("BUTTON");
    expect(branch?.getAttribute("aria-disabled")).toBe("true");
    expect(host.querySelector('[aria-label="Rename branch"]')).toBeNull();
    expect(onRename).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });
});

function Checkout({ folder, id }: { folder: string; id: string }) {
  const checkout = useCheckedOutBranch(folder, id, true);
  const branch = checkout?.data;
  return createElement(WorkspaceBranchLabel, {
    branch: rememberedBranch,
    checkedOutBranch: branch,
    onRename: branch ? name => renameCheckedOutBranch(folder, id, branch, name) : undefined,
  });
}

it("derives detached state from the selected Cloud repository, with no rename action", async () => {
  const folder = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
  const id = `${folder}/subrepo`;
  vi.mocked(gitListBranches).mockResolvedValue([
    { name: rememberedBranch, isCheckedOut: false } as Awaited<ReturnType<typeof gitListBranches>>[number],
  ]);
  await act(async () => root.render(createElement(TooltipProvider, { children: createElement(Checkout, { folder, id }) })));
  expect(gitListBranches).toHaveBeenCalledExactlyOnceWith(id);
  expect(workspaceInspectFolder).not.toHaveBeenCalled();
  expect(host.querySelector('[aria-disabled="true"]')?.getAttribute("aria-label")).toContain("Not on a branch.");
  expect(host.querySelector('[aria-label="Rename branch"]')).toBeNull();
});

it("drops an in-flight branch rename when the Local checkout becomes detached", async () => {
  const folder = "/fixtures/workspace";
  const id = "ws_branch-fixture";
  const inspect = vi.mocked(workspaceInspectFolder);
  const checkout = { isRepo: true, hasCommits: true, branch: rememberedBranch } as Awaited<ReturnType<typeof workspaceInspectFolder>>;
  inspect.mockResolvedValueOnce(checkout).mockResolvedValueOnce({ ...checkout, branch: null });
  await act(async () => root.render(createElement(TooltipProvider, { children: createElement(Checkout, { folder, id }) })));
  const pencil = host.querySelector<HTMLButtonElement>('[aria-label="Rename branch"]');
  expect(pencil).not.toBeNull();
  act(() => pencil!.click());
  const input = host.querySelector<HTMLInputElement>('[aria-label="Branch name"]')!;
  type(input, "new-branch");
  await act(async () => { enter(input); });
  expect(inspect.mock.calls).toEqual([[folder], [folder]]);
  expect(gitRenameBranch).not.toHaveBeenCalled();
  expect(host.querySelector('[aria-disabled="true"]')).not.toBeNull();
  expect(toastError).toHaveBeenCalledExactlyOnceWith("Couldn't rename branch", {
    description: "Not on a branch. Check out a branch to rename it.",
  });
});

it("shows the branch returned by a successful rename", async () => {
  const folder = "/fixtures/success";
  const id = "ws_branch-success";
  let branch = rememberedBranch;
  vi.mocked(workspaceInspectFolder).mockImplementation(async () =>
    ({ isRepo: true, hasCommits: true, branch }) as Awaited<ReturnType<typeof workspaceInspectFolder>>);
  vi.mocked(gitRenameBranch).mockImplementation(async () => (branch = "dev/new-branch"));
  await act(async () => root.render(createElement(TooltipProvider, { children: createElement(Checkout, { folder, id }) })));
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="Rename branch"]')!.click());
  const input = host.querySelector<HTMLInputElement>('[aria-label="Branch name"]')!;
  type(input, "new-branch");
  await act(async () => enter(input));
  expect(gitRenameBranch).toHaveBeenCalledExactlyOnceWith({ workspaceId: id, newName: "new-branch", expectedBranch: rememberedBranch });
  expect(host.textContent).toContain("dev/new-branch");
});
