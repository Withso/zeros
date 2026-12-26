import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../../state/cloud-workspace-catalog", () => ({ canReadCloudWorkspace: () => true, getCloudWorkspaceDocuments: () => [], subscribeCloudWorkspaces: () => () => {},
  cloudWorkspaceCatalogConfirmed: () => true, subscribeCloudWorkspaceRefresh: () => () => {} }));
import { startAccountStream } from "../../state/cloud-account-stream";
import type { AccountStreamLiveSnapshot } from "../../../../shared/cloud-account-stream";
import { cloudLiveTurnOf } from "../sidebar-cloud-live";

const ORG = "22222222-2222-4222-8222-222222222222", W = "11111111-1111-4111-8111-111111111111";
let stop: (() => void) | undefined;
afterEach(() => { stop?.(); stop = undefined; });

describe("a cloud row's turn on another Mac", () => {
  it("reads the account stream for the workspace row only, never a Local folder or a path inside the checkout", async () => {
    let announce: ((value: AccountStreamLiveSnapshot) => void) | undefined;
    stop = startAccountStream({
      listen: async (event, handler) => { if (event === "cloud-account-live") announce = handler as never; return () => {}; },
      follow: async () => true, state: async () => ({ open: true, live: true, answered: [W], proven: {}, generation: 1 }), behind: async () => false,
    }, () => []);
    await vi.waitFor(() => expect(announce).toBeDefined());
    expect(cloudLiveTurnOf(`cloud://${ORG}/${W}`)).toBeNull();
    announce!({ [W]: { a: { state: "working", revision: 2, startedAt: 1 } } });
    expect(cloudLiveTurnOf(`cloud://${ORG}/${W}`)).toBe("working");
    expect(cloudLiveTurnOf(`cloud://${ORG.toUpperCase()}/${W.toUpperCase()}`)).toBe("working");
    expect(cloudLiveTurnOf(`cloud://${ORG}/${W}/src`)).toBeNull();
    expect(cloudLiveTurnOf(`/Users/me/${W}`)).toBeNull();
    announce!({ [W]: { a: { state: "waiting", revision: 3 }, "b c": { state: "working", revision: 1 } } });
    expect(cloudLiveTurnOf(`cloud://${ORG}/${W}`)).toBe("waiting");
    // Of one chat, by the id that this app has for it.
    expect(["a", "b%20c", "c"].map(chat => cloudLiveTurnOf(`cloud:${ORG}:${W}:${chat}`))).toEqual(["waiting", "working", null]);
  });
});
