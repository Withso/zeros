// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";

const world = vi.hoisted(() => ({
  states: {} as Record<string, string | null>, copy: null as unknown, roots: {} as Record<string, string>, asked: [] as unknown[], electron: true,
  document: undefined as unknown, listeners: new Set<() => void>(),
}));
vi.mock("../place", () => ({ placeState: (folder: string) => world.states[folder] ?? null, followPlaceState: (_folder: string, listener: () => void) => { world.listeners.add(listener); return () => world.listeners.delete(listener); } }));
vi.mock("../../../platform/workspace-sync", () => ({ startWorkspaceSyncStatus: () => () => {}, useWorkspaceSyncStatus: (id: string | null) => id ? world.copy : null }));
vi.mock("../../../platform/runtime", async original => ({ ...await original<object>(), isElectron: () => world.electron }));
vi.mock("../../../state/cloud-workspace-catalog", async original => ({ ...await original<object>(), cloudWorkspaceDocument: () => world.document }));
vi.mock("../../repositories/local-copy-root", () => ({ useLocalCopyRoot: (repository?: string) => { world.asked.push(repository); return repository && world.roots[repository]; } }));
vi.mock("../../../platform/bridge/remote-host-bridge", async original => ({ ...await original<object>(), activeRemoteHostBridge: () => ({ host: () => ({ name: "studio-linux" }), rows: { view: () => [{ key: THERE, github: "acme/web" }] } }) }));

import { useRunOffer, type RunOffer } from "../use-run-offer";

const MAC = "/Users/arun/zeros/lisbon", CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", ROOT = "/Users/arun/code/web";
const THERE = remoteWorkspaceKey({ hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", workspaceId: "22222222-2222-4222-8222-222222222222" });
let root: Root, offer: RunOffer | null;
function Probe({ folder }: { folder: string | null }) { offer = useRunOffer(folder); return null; }
const offered = async (folder: string | null) => { await act(async () => root.render(createElement(Probe, { folder, key: Math.random() }))); return offer; };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.assign(world, { states: { [MAC]: "ready", [ROOT]: "ready", [CLOUD]: "ready", [THERE]: "ready" }, copy: null, roots: { "acme/web": ROOT }, asked: [], electron: true, document: { repository: { owner: "acme", name: "web" } } });
  root = createRoot(document.createElement("div"));
});
afterEach(async () => { await act(async () => root.unmount()); expect(world.listeners.size).toBe(0); });

it("only runs in the workspace itself on this Mac, without a second choice", async () => {
  expect(await offered(MAC)).toEqual({ label: "Run", place: { folder: MAC, cwd: MAC } });
  expect(await offered(null)).toBeNull();
  world.states[MAC] = null;
  expect(await offered(MAC)).toBeNull();
});

it("names where it runs, and offers this Mac's folder of the repository beside it", async () => {
  expect(await offered(CLOUD)).toEqual({ label: "Run in cloud", place: { folder: CLOUD, cwd: CLOUD }, here: { folder: CLOUD, cwd: ROOT, here: true } });
  expect(await offered(THERE)).toEqual({ label: "Run on studio-linux", place: { folder: THERE, cwd: THERE }, here: { folder: THERE, cwd: ROOT, here: true } });
});

it("prefers the copy that belongs to the workspace", async () => {
  const copy = "/Users/arun/zeros/cloud-sync/web/lisbon";
  world.copy = { workspaceId: "w", state: "in_sync", problems: 0, folder: copy };
  world.states[copy] = "ready";
  expect((await offered(CLOUD))?.here?.cwd).toBe(copy);
});

it.each([
  ["this Mac has neither", () => { world.roots = {}; }],
  ["its engine is too old for it", () => { world.states[ROOT] = null; }],
  ["the app isn't on a Mac", () => { world.electron = false; }],
  ["the workspace holds several repositories", () => { world.document = { repository: { owner: "acme", name: "web" }, repositories: [{}, {}] }; }],
])("has no second choice where %s", async (_why, change) => {
  change();
  expect((await offered(CLOUD))?.here).toBeUndefined();
});

it("keeps this Mac's choice while the workspace sleeps or its computer is away", async () => {
  world.states[CLOUD] = "wakes";
  expect(await offered(CLOUD)).toMatchObject({ asleep: true, here: { cwd: ROOT } });
  world.states[CLOUD] = "asleep";
  expect(await offered(CLOUD)).toMatchObject({ off: "The workspace is asleep", here: { cwd: ROOT } });
  world.states[THERE] = "away";
  expect(await offered(THERE)).toMatchObject({ off: "Connect to that computer first.", here: { cwd: ROOT } });
  world.states[THERE] = null;
  expect(await offered(THERE)).toBeNull();
});
