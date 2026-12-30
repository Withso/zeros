import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENGINE_DEBUG_MESSAGE, FAILED_CHECKS_MESSAGE } from "../../../shared/failed-checks";
import { closeZerosDb } from "../db";
import { seedGithubCredential } from "../git/engine-token-store";
import type { PullRequestWatch } from "../git/pull-request-watch";
import type { pullRequestWatchPorts } from "../git/pull-request-watch-ports";
import { setStateRootForTesting } from "../git/state";
import { ZerosEngine } from "../index";
import type { WorkspaceService } from "../workspace/service";

type Host = Parameters<typeof pullRequestWatchPorts>[0];
interface Internals {
  running: boolean;
  desktopWrite?: (line: string) => void;
  pullRequests: { watch: PullRequestWatch; host: Host; setOrganizations(ids: readonly string[]): void };
  handleHostControlLine(line: string): void;
  emitTurnState(prompt: Record<string, unknown>, state: string): void;
  desktopEndpoint(): { attach(write: (line: string) => void, access: Record<string, unknown>): { detach(): void } };
  router: { broadcastLocal(message: unknown): void };
  broadcast(message: unknown): void;
  publishPrivateHostControl(line: string): void;
  workspace: WorkspaceService;
  sessionWorkspace: Map<string, string>;
}

let root: string;
const make = (independent = false) => new ZerosEngine({ root, port: 29_911, ...(independent ? { independent: true } : {}) } as never) as unknown as Internals;
const spies = (engine: Internals) => ({
  start: vi.spyOn(engine.pullRequests.watch, "start"), stop: vi.spyOn(engine.pullRequests.watch, "stop"),
  connectionChanged: vi.spyOn(engine.pullRequests.watch, "connectionChanged"), turnEnded: vi.spyOn(engine.pullRequests.watch, "turnEnded"),
});

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "zeros-pr-engine-")));
  setStateRootForTesting(root);
});
afterEach(() => {
  seedGithubCredential(null, null);
  closeZerosDb();
  setStateRootForTesting(null);
  rmSync(root, { recursive: true, force: true });
});

describe("the engine's reader of pull requests", () => {
  it("hears about a credential, and about every turn that ends", () => {
    const engine = make(), watch = spies(engine);
    engine.handleHostControlLine(JSON.stringify({ type: "host.githubCredential", method: "pat", credential: null }));
    engine.handleHostControlLine(JSON.stringify({ type: "host.githubToken", token: null }));
    expect(watch.connectionChanged).toHaveBeenCalledTimes(2);
    engine.sessionWorkspace.set("session", "workspace");
    const prompt = { agentId: "codex", sessionId: "session", turnId: "turn", startedAt: 1 };
    engine.emitTurnState(prompt, "running");
    expect(watch.turnEnded).not.toHaveBeenCalled();
    for (const state of ["completed", "failed", "cancelled"]) engine.emitTurnState(prompt, state);
    expect(watch.turnEnded.mock.calls).toEqual([["workspace"], ["workspace"], ["workspace"]]);
    engine.emitTurnState({ ...prompt, sessionId: "no-workspace" }, "completed");
    expect(watch.turnEnded).toHaveBeenCalledTimes(3);
  });

  it("reads only while the desktop is attached to an engine that runs without it", () => {
    const engine = make(true), watch = spies(engine);
    engine.running = true;
    const desktop = engine.desktopEndpoint().attach(vi.fn(), {});
    expect(watch.start).toHaveBeenCalledTimes(1);
    expect(watch.stop).not.toHaveBeenCalled();
    desktop.detach();
    expect(watch.stop).toHaveBeenCalledTimes(1);
  });

  it("tells main about failed checks over the private line, and only local windows about new readings", () => {
    const engine = make();
    const line = vi.spyOn(engine, "publishPrivateHostControl").mockImplementation(() => {});
    const local = vi.spyOn(engine.router, "broadcastLocal").mockImplementation(() => {});
    const everyone = vi.spyOn(engine, "broadcast").mockImplementation(() => {});
    const notice = { commit: "o/r#1@abc", prNumber: 1, checks: ["test"], workspaces: [{ id: "a", name: "A" }] };
    engine.pullRequests.host.notify(notice);
    expect(line.mock.calls).toEqual([[`${JSON.stringify({ type: FAILED_CHECKS_MESSAGE, ...notice })}\n`]]);
    engine.pullRequests.host.log("[pull requests] round requests=1");
    expect(line).toHaveBeenLastCalledWith(`${JSON.stringify({ type: ENGINE_DEBUG_MESSAGE, text: "[pull requests] round requests=1" })}\n`);
    engine.pullRequests.host.changed(["a"]);
    expect(local).toHaveBeenCalledWith(expect.objectContaining({ type: "DB_CHANGED", kinds: ["pullRequests"], workspaceIds: ["a"] }));
    expect(everyone).not.toHaveBeenCalled();
    engine.pullRequests.host.rowsChanged();
    expect(everyone).toHaveBeenCalledWith(expect.objectContaining({ type: "DB_CHANGED", kinds: ["workspaces"] }));
  });

  it("gives its readings to this Mac's window and never to another client", async () => {
    const engine = make();
    const seen = [{ workspaceId: "a", prNumber: 1, readAt: 5, source: "engine", pr: {}, checks: null }];
    vi.spyOn(engine.pullRequests.watch, "observations").mockReturnValue(seen as never);
    const observations = { pullRequestReadings: vi.fn((_refresh: boolean) => engine.pullRequests.watch.observations()) };
    await expect(engine.workspace.handle("gh.prObserved", {}, { hostLocalResources: true, remote: false, ...observations } as never)).resolves.toEqual(seen);
    await expect(engine.workspace.handle("gh.prObserved", { workspaceIds: ["b"] }, { hostLocalResources: true, remote: false, ...observations } as never)).resolves.toEqual([]);
    expect(observations.pullRequestReadings).toHaveBeenLastCalledWith(false);
    await expect(engine.workspace.handle("gh.prObserved", { refresh: true }, { hostLocalResources: true, remote: false, ...observations } as never)).resolves.toEqual(seen);
    expect(observations.pullRequestReadings).toHaveBeenLastCalledWith(true);
    expect(engine.workspace.isRemoteAllowed("gh.prObserved")).toBe(false);
    await expect(engine.workspace.handle("gh.prObserved", {}, { hostLocalResources: false, remote: true })).rejects.toThrow();
  });

  it("learns from this Mac's window alone which organizations the signed-in person has", async () => {
    const engine = make(), watch = spies(engine);
    const own = { hostLocalResources: true, remote: false, setPullRequestOrganizations: engine.pullRequests.setOrganizations } as never;
    expect(engine.pullRequests.host.hasOrganization("one")).toBe(false);
    await engine.workspace.handle("gh.prOrganizations", { organizationIds: ["one", 2] }, own);
    expect(["one", "two"].map(engine.pullRequests.host.hasOrganization)).toEqual([true, false]);
    expect(watch.connectionChanged).toHaveBeenCalledOnce();
    await engine.workspace.handle("gh.prOrganizations", { organizationIds: [] }, own);
    expect(engine.pullRequests.host.hasOrganization("one")).toBe(false);
    expect(engine.workspace.isRemoteAllowed("gh.prOrganizations")).toBe(false);
    await expect(engine.workspace.handle("gh.prOrganizations", { organizationIds: ["one"] }, { hostLocalResources: false, remote: true })).rejects.toThrow();
    expect(engine.pullRequests.host.hasOrganization("one")).toBe(false);
  });
});
