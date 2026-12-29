// Real Files, tabs, tree and Pierre editors. Only workspace I/O is simulated;
// writes can be held to exercise typing, navigation and failure races.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import "./isolated-editor-drafts";
import { createRoot } from "react-dom/client";
import { createTwoFilesPatch, diffLines } from "diff";
import { Toaster, toast } from "sonner";
import type { Workspace, StatusResult } from "../platform/git";
import type { BridgeMessage } from "../platform/bridge/messages";
import { parseCloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import { BridgeContext } from "../platform/bridge/use-bridge";
import { WorkspaceRuntimeClient } from "../platform/bridge/workspace-runtime-client";
import { setActiveBridge } from "../platform/bridge/active-bridge";
import {
  accountPresentationOwner,
  bindAccountPresentationOwner,
  isolateAccountPresentationStorageForTests,
} from "../platform/account-presentation-cache";
import { setSetting } from "../platform/settings";
import { acceptCloudWorkspaceDocument } from "../state/cloud-workspace-catalog";
import { useWorkspaceStore } from "../state/workspace-store";
import { setWorkspaceRowsForTesting } from "../state/use-projects";
import { FilesTab } from "../shell/workbench/tabs/files-tab";
import { WorkbenchTabStrip } from "../shell/workbench/tab-strip";
import { WorkbenchTabFrame } from "../shell/workbench/tab-status";
import { defaultScopeFor } from "../shell/workbench/tab-model";
import { buildDirectFileOpenAction } from "../shell/workbench/direct-file-open";
import { DiffWorkerPoolProvider } from "../shell/workbench/diff-worker-pool";
import { triggerGitRefresh } from "../shell/use-git-refresh-key";
import { ActionsCtx } from "../features/agent/sessions-context";
import { TooltipProvider } from "../shared/ui/primitives";
import { setPrefs } from "../shared/theme/store";
import { decodeAs, encodedSave, encodeText, readText } from "@zeros/protocol/text-encoding";

// URL input selects a fixed fixture; it must never become persisted app data.
const requestedOwner = new URLSearchParams(location.search).get("owner");
const owner =
  requestedOwner === "cloud"
    ? "cloud"
    : requestedOwner === "organization"
      ? "organization"
      : requestedOwner === "plain"
        ? "plain"
        : "personal";
// A runtime from before git.blame refuses it the way an older cloud worker does.
const blameUnsupported = new URLSearchParams(location.search).get("blame") === "unsupported";
const cloud =
  "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const roots = [
  owner === "cloud" ? cloud : `/${owner}/project`,
  "/organization/other",
];
const cloudTarget = parseCloudWorkspaceKey(roots[0]);
if (cloudTarget) {
  const { organizationId, workspaceId } = cloudTarget;
  const createdBy = "33333333-3333-4333-8333-333333333333";
  isolateAccountPresentationStorageForTests();
  bindAccountPresentationOwner(accountPresentationOwner("https://api.example.test", createdBy));
  acceptCloudWorkspaceDocument({
    id: workspaceId,
    organizationId,
    teamId: organizationId,
    createdBy,
    name: "Files fixture",
    placement: "cloud",
    status: "ready",
    version: 1,
    error: null,
    createdAt: "2026-10-15T00:00:00Z",
    updatedAt: "2026-10-15T00:00:00Z",
    deletedAt: null,
    capabilities: { canWrite: true, canManage: false, canStart: true, startUnavailableReason: null },
    repository: { forge: "github.com", owner: "example", name: "files", revision: "refs/heads/main" },
    generation: {
      number: 1,
      architecture: "x86_64",
      resources: { cpuMillicores: 2000, memoryMiB: 4096, storageMiB: 20480 },
      observedState: "running",
      lastObservedAt: null,
    },
  });
}
const workspaces = roots.map(
  (root, index) =>
    ({
      id: owner === "plain" ? `local:editor-${index}` : root,
      path: root,
      repoRoot: root,
      repoSlug: `editor-${index}`,
      baseBranch: "main",
    }) as Workspace,
);
setSetting(
  "projects-v1",
  workspaces.map((workspace, index) => ({
    id: `project-${index}`,
    name: `Files ${index}`,
    repoRoot: workspace.path,
    repoSlug: workspace.repoSlug,
    originUrl: null,
    addedAt: 1,
    isGitRepository: owner !== "plain",
  })),
);
for (const workspace of workspaces)
  setWorkspaceRowsForTesting(workspace.repoSlug, [workspace]);

const BEFORE = Array.from(
  { length: 48 },
  (_, i) => `export const line${i + 1} = ${i + 1};\n`,
).join("");
const SOURCE = BEFORE.replace("line8 = 8", "line8 = 80");
const CONFLICT = "<<<<<<< HEAD\nleft\n=======\nright\n>>>>>>> incoming\n";
const initial: Record<string, string> = {
  "sample.ts": SOURCE,
  "notes.md": "# Notes\n\nEditable notes.\n",
  "clean.ts": "export const clean = true;\n",
  "restored.ts": "export const restored = true;\n",
  "empty.txt": "",
  "new.txt": "new file\n",
  "renamed.ts": "export const renamed = true;\n",
  "crlf.ts": "first\r\nsecond\r\nthird",
  "conflict.ts": CONFLICT,
};
const FRENCH = `# Messages de l’application
app.titre=Zeros
menu.préférences=Préférences
menu.déconnexion=Déconnexion
erreur.connexion=Échec de la connexion. Veuillez réessayer.
erreur.réseau=Le réseau est indisponible.
bouton.annuler=Annuler
bouton.créer=Créer
date.format=dd/MM/yyyy
crédit=5\u00a0€
`;
const inFrench = encodeText(FRENCH, "windows-1252");
/** Files that aren't UTF-8 are held as bytes. */
const encodedFiles = new Map<string, Uint8Array>([
  ["locales/fr.properties", "bytes" in inFrench ? inFrench.bytes : new Uint8Array()],
  ["locales/messages-de-connexion.fr.properties", "bytes" in inFrench ? inFrench.bytes : new Uint8Array()],
  ["data/export.csv", Uint8Array.from("id;nom;ville\n1;Ren\u00e9e\u0081;Orl\u00e9ans\n2;Zo\u00eb;Paris\n", (letter) => letter.charCodeAt(0))],
]);
for (const [path, bytes] of encodedFiles) initial[path] = readText(bytes)!.content;
const files = new Map(
  roots.map((root) => [root, new Map(Object.entries(initial))]),
);
const base = new Map(
  Object.entries({
    ...initial,
    "sample.ts": BEFORE,
    "crlf.ts": "first\r\nold\r\nthird",
    "gone.ts": "deleted\n",
  }),
);
base.delete("new.txt");
base.delete("empty.txt");
let holdWrites = false;
let failNext = false;
const pending: (() => void)[] = [];
const writes: { root: string; path: string; content: string }[] = [];
const requests: { op?: string; params?: Record<string, unknown> }[] = [];
const noop = () => {};
function status(root: string): StatusResult {
  const current = files.get(root)!;
  return {
    staged: [
      { path: "renamed.ts", oldPath: "old.ts", status: "renamed" },
      { path: "restored.ts", status: "added" },
    ],
    unstaged: [...base]
      .filter(
        ([path, content]) =>
          path !== "renamed.ts" && current.get(path) !== content,
      )
      .map(([path]) => ({
        path,
        status: current.has(path) ? "modified" : "deleted",
      })),
    untracked: [...current.keys()].filter((path) => !base.has(path)),
    conflicted: [{ path: "conflict.ts", status: "conflicted" }],
    conflictState: "merge",
  };
}
function patch(root: string, path: string): string {
  const before = base.get(path),
    after = files.get(root)!.get(path);
  if (before === after)
    return path === "renamed.ts"
      ? "diff --git a/old.ts b/renamed.ts\nsimilarity index 100%\nrename from old.ts\nrename to renamed.ts\n"
      : "";
  if (before === undefined) return "";
  return (
    `diff --git a/${path} b/${path}\n${after === undefined ? "deleted file mode 100644\n" : ""}` +
    createTwoFilesPatch(
      `a/${path}`,
      after === undefined ? "/dev/null" : `b/${path}`,
      before,
      after ?? "",
      undefined,
      undefined,
      { context: Infinity },
    )
  );
}
const BLAME_COMMITS = {
  ["a".repeat(40)]: { author: "Ada Lovelace", authorTime: Date.UTC(2026, 0, 5, 10), summary: "Add the sample constants" },
  ["b".repeat(40)]: { author: "Grace Brewster Murray Hopper", authorTime: Date.UTC(2026, 5, 18, 9), summary: "Extend the sample" },
};
/** Lines a file still shares with its base belong to a commit, in runs of twelve base lines. */
function blame(root: string, path: string) {
  const before = base.get(path),
    after = files.get(root)!.get(path);
  if (before === undefined || after === undefined)
    return { commits: {}, ranges: [], lines: 0 };
  const shas = Object.keys(BLAME_COMMITS);
  const ranges: { sha: string; start: number; count: number }[] = [];
  let baseLine = 0,
    line = 1;
  for (const part of diffLines(before, after)) {
    const count = part.count ?? 0;
    if (part.removed) {
      baseLine += count;
      continue;
    }
    if (!part.added)
      for (let offset = 0; offset < count; offset += 1, baseLine += 1) {
        const sha = shas[Math.floor(baseLine / 12) % shas.length]!,
          last = ranges.at(-1);
        if (last?.sha === sha && last.start + last.count === line + offset)
          last.count += 1;
        else ranges.push({ sha, start: line + offset, count: 1 });
      }
    line += count;
  }
  return { commits: BLAME_COMMITS, ranges, lines: line - 1 };
}
class FixtureBridge extends WorkspaceRuntimeClient {
  constructor() {
    super({
      open: async () => {
        throw new Error("Unexpected connection");
      },
      workspaces: () => workspaces.map((workspace) => ({ ...workspace })),
    });
  }
  override get status() {
    return "connected" as const;
  }
  override statusForWorkspace() {
    return "connected" as const;
  }
  override onWorkspaceStatusChange(_folder: string, callback: () => void) {
    callback();
    return noop;
  }
  override async request<T extends BridgeMessage = BridgeMessage>(
    message: Partial<BridgeMessage> & { type: string },
  ): Promise<T> {
    return this.respond<T>(message, false);
  }
  override async requestConnected<T extends BridgeMessage = BridgeMessage>(
    message: Partial<BridgeMessage> & { type: string },
  ): Promise<T> {
    return this.respond<T>(message, true);
  }
  private async respond<T extends BridgeMessage>(
    message: Partial<BridgeMessage> & { type: string },
    connectedOnly: boolean,
  ): Promise<T> {
    const request = message as {
      op?: string;
      params?: Record<string, unknown>;
    };
    requests.push(request);
    if (owner === "plain" && (request.op === "git.diff" || request.op === "git.blame"))
      throw new Error("not a git repository");
    if (blameUnsupported && request.op === "git.blame")
      return {
        type: "WORKSPACE_ERROR",
        op: request.op,
        code: "CLOUD_V2_UNSUPPORTED",
        message: "This operation is not available in cloud workspaces yet.",
      } as unknown as T;
    const root = String(request.params?.workspaceId ?? roots[0]);
    const path = String(request.params?.path ?? request.params?.filePath ?? "");
    const current = files.get(root) ?? files.get(roots[0])!;
    let result: unknown = {};
    const encoded = encodedFiles.get(path);
    if (request.op === "file.read")
      result = encoded
        ? { kind: "text", path, bytes: encoded.length, ...readText(encoded, request.params?.encoding as string | undefined) }
        : current.has(path)
        ? {
            kind: "text",
            path,
            content: current.get(path),
            bytes: current.get(path)!.length,
          }
        : {
            kind: "error",
            path,
            bytes: 0,
            error: "file no longer exists on disk",
          };
    const save = request.op === "file.write" && encodedSave(request.params ?? {});
    if (save) {
      const written = save.convert ? { bytes: new TextEncoder().encode(save.encodedText) } : encodeText(save.encodedText, save.encoding);
      const ok = encoded && decodeAs(encoded, save.encoding) === save.expectedContent && "bytes" in written;
      if (ok) encodedFiles.set(path, written.bytes);
      return { type: "WORKSPACE_RESPONSE", result: { kind: ok ? "success" : "error", path, bytes: 0 } } as unknown as T;
    }
    if (request.op === "file.write") {
      const content = String(request.params?.content ?? "");
      writes.push({ root, path, content });
      if (holdWrites)
        await new Promise<void>((resolve) => pending.push(resolve));
      if (failNext) {
        failNext = false;
        result = {
          kind: "error",
          path,
          bytes: 0,
          error: "Fixture write failed",
        };
      } else {
        current.set(path, content);
        result = { kind: "success", path, bytes: content.length };
      }
    }
    if (request.op === "file.tree") {
      if (root === cloud && !connectedOnly)
        throw new Error("Cloud fixture file listing must use the existing connection");
      result = { files: [...current.keys(), "gone.ts"], designDirectories: [] };
    }
    if (request.op === "file.ignored") result = { entries: [] };
    if (request.op === "git.status") result = status(root);
    if (request.op === "git.diff")
      result = {
        hunks: [],
        patch: path
          ? patch(root, path)
          : [...base.keys()].map((path) => patch(root, path)).join(""),
      };
    if (request.op === "git.blame") result = blame(root, path);
    if (request.op === "git.changeCounts")
      result = { all: 4, uncommitted: 4, staged: 1, unstaged: 3 };
    if (request.op === "git.log") result = { commits: [] };
    if (request.op === "turns.list") result = { turns: [] };
    if (request.op === "workspace.list") result = { workspaces };
    if (request.op === "workspace.archived") result = { workspaces: [] };
    if (request.op === "codeReview.list")
      result = { workspaceId: root, threads: [], partial: false };
    return { type: "WORKSPACE_RESPONSE", result } as unknown as T;
  }
}
const bridge = new FixtureBridge();
setActiveBridge(bridge);
const scopes = Object.fromEntries(
  roots.map((root) => {
    const scope = defaultScopeFor(root);
    const tab = scope.tabs.find((tab) => tab.type === "files")!;
    return [
      root,
      {
        ...scope,
        activeId: tab.id,
        tabs: scope.tabs.map((item) =>
          item === tab
            ? {
                ...item,
                filePath: "sample.ts",
                title: "sample.ts",
                fileTreeVisible: true,
              }
            : item,
        ),
      },
    ];
  }),
);
useWorkspaceStore.setState({
  activeChatId: null,
  activePage: "workspace",
  newAgentFolder: roots[0],
  workbenchByScope: scopes,
});
Object.assign(window, {
  __fileEditor: {
    requests: () => requests,
    writes: () => writes,
    pending: () => pending.length,
    source: () => SOURCE,
    before: () => BEFORE,
    disk: (path = "sample.ts", root = roots[0]) => files.get(root)?.get(path),
    bytes: (path: string) => [...encodedFiles.get(path)!],
    hold: () => {
      holdWrites = true;
    },
    fail: () => {
      failNext = true;
    },
    theme: (mode: "dark" | "light") => {
      toast.dismiss();
      setPrefs({ mode });
    },
    release: () => {
      holdWrites = false;
      for (const resolve of pending.splice(0)) resolve();
    },
    external: (path: string, content: string | null) => {
      const root = useWorkspaceStore.getState().newAgentFolder!;
      if (content === null) files.get(root)!.delete(path);
      else files.get(root)!.set(path, content);
      triggerGitRefresh(root);
    },
    open: (path: string) => {
      const state = useWorkspaceStore.getState(),
        root = state.newAgentFolder!;
      const scope = state.workbenchByScope[root];
      state.dispatch(
        buildDirectFileOpenAction(scope.tabs, path, {
          scope: root,
          preferredExistingTabId: scope.activeId,
          literalPath: true,
        }),
      );
    },
    switchOwner: () =>
      useWorkspaceStore.setState((state) => ({
        newAgentFolder: state.newAgentFolder === roots[0] ? roots[1] : roots[0],
      })),
    state: () => {
      const state = useWorkspaceStore.getState();
      return state.workbenchByScope[state.newAgentFolder!];
    },
  },
});

function Fixture() {
  const cwd = useWorkspaceStore((state) => state.newAgentFolder!);
  const state = useWorkspaceStore((value) => value.workbenchByScope[cwd]);
  return (
    <TooltipProvider>
      <ActionsCtx.Provider value={{} as never}>
        <DiffWorkerPoolProvider>
          <main
            data-zeros-root
            className="bg-bg1 text-fg1 flex h-screen min-w-0 flex-col"
          >
            <div className="h-10 shrink-0">
              <WorkbenchTabStrip
                tabs={state.tabs}
                activeId={state.activeId}
                folderKey={cwd}
                workspaceId={cwd}
              />
            </div>
            <div className="relative min-h-0 flex-1">
              {state.tabs
                .filter((tab) => tab.type === "files")
                .map((tab) => (
                  <div
                    key={`${cwd}:${tab.id}`}
                    hidden={tab.id !== state.activeId}
                    className="h-full"
                    {...(tab.id !== state.activeId ? { inert: "" } : {})}
                  >
                    <WorkbenchTabFrame
                      tab={tab}
                      folder={cwd}
                      active={tab.id === state.activeId}
                    >
                      <FilesTab
                        tab={tab}
                        active={tab.id === state.activeId}
                        scope={cwd}
                      />
                    </WorkbenchTabFrame>
                  </div>
                ))}
            </div>
            <Toaster />
          </main>
        </DiffWorkerPoolProvider>
      </ActionsCtx.Provider>
    </TooltipProvider>
  );
}
createRoot(document.getElementById("root")!).render(
  <BridgeContext.Provider value={bridge}>
    <Fixture />
  </BridgeContext.Provider>,
);
