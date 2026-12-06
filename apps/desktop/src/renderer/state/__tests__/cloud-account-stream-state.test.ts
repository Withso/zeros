import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../cloud-workspace-catalog", () => ({ canReadCloudWorkspace: () => true, getCloudWorkspaceDocuments: () => [], subscribeCloudWorkspaces: () => () => {},
  cloudWorkspaceCatalogConfirmed: () => true, subscribeCloudWorkspaceRefresh: () => () => {} }));
import { accountStreamLive, accountStreamLiveTurn, accountStreamState, startAccountStream } from "../cloud-account-stream";
import type { AccountStreamLiveSnapshot, AccountStreamState } from "../../../../shared/cloud-account-stream";

const W = "11111111-1111-4111-8111-111111111111";
const state = (generation: number): AccountStreamState => ({ open: true, live: true, answered: [W], proven: {}, generation });
let stop: (() => void) | undefined;
afterEach(() => { stop?.(); stop = undefined; });

describe("the renderer's copy of main's account stream state", () => {
  it("never lets a late startup reply overwrite a newer announcement", async () => {
    let reply!: (value: AccountStreamState) => void, announce!: (value: AccountStreamState) => void;
    stop = startAccountStream({
      listen: async (event, handler) => { if (event === "cloud-account-stream") announce = handler as never; return () => {}; },
      follow: async () => true, state: () => new Promise(resolve => { reply = resolve; }), behind: async () => false,
    }, () => []);
    await Promise.resolve(); await Promise.resolve();
    announce(state(5));
    reply(state(3));
    await Promise.resolve(); await Promise.resolve();
    expect(accountStreamState().generation).toBe(5);
  });

  it("takes the startup reply when nothing was announced first", async () => {
    stop = startAccountStream({ listen: async () => () => {}, follow: async () => true, state: async () => state(7), behind: async () => false }, () => []);
    await vi.waitFor(() => expect(accountStreamState().generation).toBe(7));
  });
});

describe("live-v1 in the renderer: another Mac's turn on this Mac's sidebar", () => {
  const ORG = "22222222-2222-4222-8222-222222222222";
  const start = (reply: AccountStreamLiveSnapshot = {}) => {
    let announce!: (value: AccountStreamLiveSnapshot) => void;
    const began: Array<{ workspaceId: string; at: number }> = [];
    stop = startAccountStream({
      listen: async (event, handler) => { if (event === "cloud-account-live") announce = handler as never; return () => {}; },
      follow: async () => true, state: async () => state(1), behind: async () => false, live: async () => reply,
      began: (target, at) => began.push({ workspaceId: target.workspaceId, at }),
    }, () => [{ organizationId: ORG, workspaceId: W }]);
    return { announce: (value: AccountStreamLiveSnapshot) => announce(value), began };
  };

  it("ranks a turn waiting on a person above one that runs, and ignores failed and unknown workspaces", () => {
    const snapshot: AccountStreamLiveSnapshot = { [W]: { a: { state: "working", revision: 2 }, b: { state: "failed", revision: 1 } } };
    expect(accountStreamLiveTurn(snapshot, W.toUpperCase())).toBe("working");
    expect(accountStreamLiveTurn({ [W]: { ...snapshot[W], c: { state: "waiting", revision: 3 } } }, W)).toBe("waiting");
    expect(accountStreamLiveTurn({ [W]: { b: { state: "failed", revision: 1 } } }, W)).toBeNull();
    expect(accountStreamLiveTurn(snapshot, ORG)).toBeNull();
  });

  it("publishes main's snapshot and moves recency once per turn, at the server's start time", async () => {
    const { announce, began } = start();
    await vi.waitFor(() => expect(announce).toBeDefined());
    await Promise.resolve();
    announce({ [W]: { a: { state: "queued", revision: 1 } } });
    expect(accountStreamLive()[W]?.a?.state).toBe("queued");
    expect(began).toHaveLength(1);
    announce({ [W]: { a: { state: "working", revision: 2, startedAt: 5_000 } } });
    announce({ [W]: { a: { state: "waiting", revision: 3, startedAt: 5_000 } } });
    expect(began.slice(1)).toEqual([{ workspaceId: W, at: 5_000 }]);
    announce({});
    announce({ [W]: { a: { state: "working", revision: 5, startedAt: 9_000 } } });
    expect(began.at(-1)).toEqual({ workspaceId: W, at: 9_000 });
    expect(began).toHaveLength(3);
    stop?.(); stop = undefined;
    expect(accountStreamLive()).toEqual({});
  });

  it("takes turns already running at startup without calling them new activity", async () => {
    const { began } = start({ [W]: { a: { state: "working", revision: 4, startedAt: 1_000 } } });
    await vi.waitFor(() => expect(accountStreamLive()[W]?.a?.revision).toBe(4));
    expect(began).toEqual([]);
  });
});
