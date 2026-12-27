// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";

const h = vi.hoisted(() => ({ toast: vi.fn(), remote: vi.fn(), there: "yes" as "yes" | "not-connected" | null, readers: [] as string[] }));
vi.mock("../../shared/ui/primitives/elements", async original => ({ ...await original<object>(), toast: { error: h.toast } }));
vi.mock("../use-remote-change", async original => ({
  ...await original<object>(), setRemoteWorkspaceStatus: h.remote, useRemoteChange: (path: string) => path.startsWith("remote-host:") ? h.there : null,
}));
vi.mock("../cloud-workspace-creators", async original => ({ ...await original<object>(), useCloudFolderIsReader: (path: string) => h.readers.includes(path) }));

import { setActiveBridge } from "../../platform/bridge/active-bridge";
import { cloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { WorkspaceRuntimeClient, type WorkspaceRuntimeOptions } from "../../platform/bridge/workspace-runtime-client";
import type { RuntimeClient } from "../../platform/bridge/ws-client";
import type { Workspace, WorkspaceStatus } from "../../platform/git";
import { localMainWorkspaceId } from "../local-main-workspace";
import { peekWorkspacesFor, reloadWorkspacesFor, setWorkspaceRowsForTesting, useWorkspacesFor } from "../use-projects";
import { setWorkspaceStatus, useMaySetWorkspaceStatus, useWorkspaceStatusChanges } from "../workspace-status-change";

const SLUG = "status-change";
const row = (more: Partial<Workspace> = {}) => ({
  id: "ws_a", repoSlug: SLUG, repoRoot: `/repos/${SLUG}`, branch: "zeros/a", baseBranch: "main", path: "/workspaces/a", status: "in-progress", placement: "local",
  organizationId: null, createdAt: 1, archivedAt: null, stashRef: null, prNumber: null, prState: null, prUrl: null, agentId: null, lastActiveAt: null, present: true, ...more,
}) as Workspace;
const cloud = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };

/** The Local engine, which answers a status only when told to, and lists what it saved unless its list is slow. */
function engine(slow = false) {
  let saved: WorkspaceStatus = "in-progress";
  const sent: { status: WorkspaceStatus; answer: (refusal?: string) => Promise<void> }[] = [];
  const request = vi.fn(async (message: { op: string; params: { status: WorkspaceStatus } }) => {
    if (message.op === "workspace.list" && slow) return new Promise(() => {});
    if (message.op === "workspace.list") return { type: "WORKSPACE_RESPONSE", result: { workspaces: [row({ status: saved })] } };
    return new Promise(resolve => sent.push({
      status: message.params.status,
      answer: refusal => act(async () => {
        if (!refusal) saved = message.params.status;
        resolve(refusal ? { type: "WORKSPACE_ERROR", op: message.op, code: "X", message: refusal } : { type: "WORKSPACE_RESPONSE", result: { ok: true } });
      }),
    }));
  });
  setActiveBridge({ status: "connected", request, on: () => () => {}, onStatusChange: () => () => {} } as unknown as RuntimeClient);
  return sent;
}

/** Every status that was on screen, one after the other. */
function screen(workspace: Workspace) {
  const seen: string[] = [];
  function Shown() {
    const changes = useWorkspaceStatusChanges(), { workspaces } = useWorkspacesFor(workspace.repoSlug);
    const status = changes.get(workspace.id)?.status ?? (workspaces.find(found => found.id === workspace.id) ?? workspace).status;
    if (seen.at(-1) !== status) seen.push(status);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  onTestFinished(() => act(() => root.unmount()));
  act(() => root.render(createElement(Shown)));
  return seen;
}
const set = (status: WorkspaceStatus, workspace = row()) => act(async () => setWorkspaceStatus(workspace, status));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  Object.assign(h, { there: "yes", readers: [] });
  setWorkspaceRowsForTesting(SLUG, [row()]);
});
afterEach(() => setActiveBridge(null));

it("shows the status at once and never the old one again, whatever a list says while it is saved", async () => {
  const sent = engine(), seen = screen(row());
  await set("done");
  expect(seen).toEqual(["in-progress", "done"]);
  await act(async () => { await reloadWorkspacesFor(SLUG); });
  await sent[0]!.answer();
  await act(async () => { await reloadWorkspacesFor(SLUG); });
  expect([seen, sent.length, h.toast.mock.calls]).toEqual([["in-progress", "done"], 1, []]);
});

it("doesn't wait for the next list once the engine took it", async () => {
  const sent = engine(true), seen = screen(row());
  await set("done");
  await sent[0]!.answer();
  expect([seen, peekWorkspacesFor(SLUG)!.map(({ status }) => status)]).toEqual([["in-progress", "done"], ["done"]]);
});

it("goes back and says why when the engine refuses", async () => {
  const sent = engine(), seen = screen(row());
  await set("done");
  await sent[0]!.answer("The database is locked");
  expect(seen).toEqual(["in-progress", "done", "in-progress"]);
  expect(h.toast.mock.calls).toEqual([["The database is locked"]]);
});

it("saves two quick changes one after the other, and the last one stays", async () => {
  const sent = engine(), seen = screen(row());
  await set("in-review");
  await set("backlog");
  await set("done");
  expect(sent.map(({ status }) => status)).toEqual(["in-review"]);
  await sent[0]!.answer();
  // Backlog was replaced before its turn came.
  expect(sent.map(({ status }) => status)).toEqual(["in-review", "done"]);
  await sent[1]!.answer();
  expect(seen).toEqual(["in-progress", "in-review", "backlog", "done"]);
});

it("goes back to what was saved last, and speaks only of the change that is still wanted", async () => {
  const sent = engine(), seen = screen(row());
  await set("in-review");
  await set("done");
  await sent[0]!.answer();
  await sent[1]!.answer("Refused");
  expect([seen.at(-1), h.toast.mock.calls]).toEqual(["in-review", [["Refused"]]]);
  h.toast.mockClear();
  const now = row({ status: "in-review" });
  await set("backlog", now);
  await set("done", now);
  await sent[2]!.answer("Refused");
  await sent[3]!.answer();
  expect([seen.at(-1), h.toast.mock.calls]).toEqual(["done", []]);
});

it("sends nothing for the status it has", async () => {
  const sent = engine();
  await set("in-progress");
  await set("done");
  await set("done");
  expect(sent).toHaveLength(1);
  await sent[0]!.answer();
});

it("leaves a stopped cloud workspace asleep and gives its status back", async () => {
  const open = vi.fn<WorkspaceRuntimeOptions["open"]>(async (_target, options) => {
    if (options?.wake) throw new Error("woken");
    throw new Error("The cloud workspace is stopped");
  });
  const client = new WorkspaceRuntimeClient({ open, workspaces: () => [], canReuseForWork: () => false });
  setActiveBridge(client);
  onTestFinished(() => client.dispose());
  const key = cloudWorkspaceKey(cloud), workspace = row({ id: key, path: key, repoSlug: "cloud-status", placement: "cloud", organizationId: cloud.organizationId });
  const seen = screen(workspace);
  await set("done", workspace);
  await vi.waitFor(() => expect(h.toast.mock.calls).toEqual([["The cloud workspace is stopped"]]));
  await vi.waitFor(() => expect(seen).toEqual(["in-progress", "done", "in-progress"]));
  expect(open.mock.calls.every(([, options]) => !options?.wake)).toBe(true);
});

it("tells another computer, and not the Local engine", async () => {
  const sent = engine(), key = remoteWorkspaceKey({ hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", workspaceId: cloud.workspaceId });
  const workspace = row({ id: key, path: key, repoSlug: key, placement: "remote" as never });
  h.remote.mockRejectedValueOnce(new Error("Not connected"));
  await set("done", workspace);
  expect([h.remote.mock.calls, h.toast.mock.calls, sent]).toEqual([[[key, "done"]], [["Not connected"]], []]);
});

it("lets the same people set a status in the menu and on Home", () => {
  const may = (workspace: Workspace) => {
    let answer: unknown;
    const root = createRoot(document.createElement("div"));
    act(() => root.render(createElement(() => { answer = useMaySetWorkspaceStatus(workspace); return null; })));
    act(() => root.unmount());
    return answer;
  };
  const key = cloudWorkspaceKey(cloud), there = row({ path: "remote-host:there", placement: "remote" as never });
  const cloudRow = row({ id: key, path: key, placement: "cloud" });
  expect(may(row())).toBe("yes");
  expect(may(row({ organizationId: cloud.organizationId }))).toBe("yes");
  expect(may(row({ id: localMainWorkspaceId(SLUG), path: `/repos/${SLUG}` }))).toBeNull();
  expect(may(cloudRow)).toBe("yes");
  h.readers = [key];
  expect(may(cloudRow)).toBeNull();
  for (const answer of ["yes", "not-connected", null] as const) {
    h.there = answer;
    expect(may(there)).toBe(answer);
  }
});
