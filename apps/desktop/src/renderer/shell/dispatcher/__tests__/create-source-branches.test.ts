// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Project } from "../../../state/projects-store";
import {
  computerBranchesCache,
  createBranchCatalogCache,
  createLocalBranchesCache,
  openPrsCache,
} from "../../../state/read-caches";
import { CloudComputerSourcePicker } from "../cloud-computer-source";
import { CreateFromSource } from "../create-from-source";

const repoRoot = "/fixture/repo";
const originUrl = "https://github.com/example/repo";
const githubCatalogKey = JSON.stringify([repoRoot, originUrl]);
const names = [
  "main",
  ...Array.from({ length: 4_000 }, (_, index) => `topic-${index}`),
];
const branches = names.map((name, index) => ({
  name,
  isDefault: index === 0,
  worktreePath: index === 0 ? repoRoot : null,
  lastCommitDate: 0,
}));
const reads = {
  loading: false,
  refreshing: false,
  error: null,
  refresh: () => {},
};
const forkPr = {
  number: 58,
  url: `${originUrl}/pull/58`,
  title: "Add dark mode to settings",
  baseBranch: "main",
  headBranch: "main",
  headSha: "b".repeat(40),
  headRepository: "contributor/repo",
};
let listedPr = forkPr;
const issueActions = { onPick: () => {}, onOpenSettings: () => {} };

vi.mock("../../../platform/bridge/use-bridge", () => ({
  useBridgeStatus: () => "connected",
}));
vi.mock("../../../state/use-recovering-read", () => ({
  useRecoveringRead: (cache: unknown, key: string | null) => {
    const isGitHubCatalog = key === githubCatalogKey;
    return {
      ...reads,
      data:
        cache === createLocalBranchesCache || cache === computerBranchesCache
          ? branches
          : cache === createBranchCatalogCache
            ? {
                effectiveBase: "main",
                effectiveRemote: "origin",
                listedRemote: isGitHubCatalog ? "origin" : null,
                remotes: isGitHubCatalog
                  ? [{ name: "origin", url: originUrl, isGitHub: true }]
                  : [],
                branchSource: isGitHubCatalog ? "remote" : "local",
                branches,
              }
            : cache === openPrsCache
              ? [listedPr]
              : undefined,
    };
  },
}));
vi.mock("../../../shared/ui/primitives/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => children,
  PopoverContent: ({ children }: { children: React.ReactNode }) => children,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("../../../shared/ui/primitives", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../shared/ui/primitives")>()),
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  listedPr = forkPr;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(
    names.length * 32,
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["Local", "Local GitHub", "Cloud"])(
  "mounts only a window of %s branch rows",
  async (picker) => {
    const onChange = vi.fn();
    const props = { value: null, onChange, active: true, disabled: false };
    await act(async () =>
      root.render(
        picker === "Cloud"
          ? createElement(CloudComputerSourcePicker, {
              ...props,
              repository: {
                id: "example/repo",
                owner: "example",
                name: "repo",
                defaultBranch: "main",
              },
              defaultBranch: "main",
              readKey: '["user","org","example/repo","example","repo"]',
            })
          : createElement(CreateFromSource, {
              issueActions,
              ...props,
              project: {
                id: "fixture",
                name: "repo",
                repoSlug: "repo",
                repoRoot,
                originUrl: picker === "Local GitHub" ? originUrl : null,
              } as Project,
            }),
      ),
    );

    const panel = container.querySelector(
      '[role="tabpanel"][data-state="active"]',
    )!;
    const buttons = () => Array.from(panel.querySelectorAll("button"));
    expect(buttons()[0]?.title).toBe("main");
    expect(buttons()[0]?.getAttribute("aria-pressed")).toBe("true");
    expect(buttons().length).toBeLessThan(30);
    expect(panel.querySelector('[title="topic-3999"]')).toBeNull();

    await act(async () => {
      const first = buttons()[0];
      first.focus();
      first.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "End",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const last = panel.querySelector<HTMLButtonElement>('[title="topic-3999"]');
    expect(last).not.toBeNull();
    expect(document.activeElement).toBe(last);
    expect(buttons().length).toBeLessThan(30);

    const search = container.querySelector<HTMLInputElement>(
      '[aria-label="Search sources"]',
    )!;
    await act(async () => {
      search.focus();
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(search, "topic-2391");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(buttons().map((button) => button.title)).toEqual(["topic-2391"]);
    await act(async () => buttons()[0].click());
    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ label: "topic-2391" }),
    );
  },
);

it("selects the exact Local fork PR source with a same-named base branch", async () => {
  const onChange = vi.fn();
  await act(async () =>
    root.render(
      createElement(CreateFromSource, {
        issueActions,
        onChange,
        value: null,
        project: {
          id: "fixture",
          name: "repo",
          repoSlug: "repo",
          repoRoot,
          originUrl,
        } as Project,
      }),
    ),
  );
  const prTab = Array.from(
    container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
  ).find((tab) => tab.textContent === "Pull requests")!;
  await act(async () => {
    prTab.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0 }),
    );
  });
  const row = container.querySelector<HTMLButtonElement>(
    '[title="#58 · Add dark mode to settings"]',
  )!;
  expect(row.textContent).toContain("main");
  await act(async () => row.click());
  expect(onChange).toHaveBeenCalledWith(
    expect.objectContaining({
      branch: "refs/pull/58/head",
      localPullRequest: {
        number: 58,
        remote: "origin",
        headSha: forkPr.headSha,
        targetBranch: "main",
        headBranch: "main",
        url: forkPr.url,
        headRepository: "contributor/repo",
      },
    }),
  );
});

it("updates the selected Local pull request head and target after its PR list refreshes", async () => {
  const onChange = vi.fn();
  const props = {
    onChange,
    project: {
      id: "fixture",
      name: "repo",
      repoSlug: "repo",
      repoRoot,
      originUrl,
    } as Project,
    value: {
      kind: "pr" as const,
      source: "github" as const,
      branch: "refs/pull/58/head",
      label: "#58 · Add dark mode to settings",
      prNumber: 58,
      prUrl: forkPr.url,
      localPullRequest: {
        number: 58,
        remote: "origin",
        headSha: forkPr.headSha,
        targetBranch: "main",
        headBranch: "main",
        url: forkPr.url,
        headRepository: "contributor/repo",
      },
    },
  };
  await act(async () => root.render(createElement(CreateFromSource, { ...props, issueActions })));
  expect(onChange).not.toHaveBeenCalled();
  listedPr = { ...forkPr, headSha: "c".repeat(40), baseBranch: "release" };
  await act(async () => root.render(createElement(CreateFromSource, { ...props, issueActions })));
  expect(onChange).toHaveBeenCalledExactlyOnceWith({
    ...props.value,
    localPullRequest: {
      ...props.value.localPullRequest,
      headSha: listedPr.headSha,
      targetBranch: "release",
    },
  });
});
