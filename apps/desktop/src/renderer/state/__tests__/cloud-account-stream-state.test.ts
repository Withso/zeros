import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../cloud-workspace-catalog", () => ({ canReadCloudWorkspace: () => true, getCloudWorkspaceDocuments: () => [], subscribeCloudWorkspaces: () => () => {} }));
import { accountStreamState, startAccountStream } from "../cloud-account-stream";
import type { AccountStreamState } from "../../../../shared/cloud-account-stream";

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
