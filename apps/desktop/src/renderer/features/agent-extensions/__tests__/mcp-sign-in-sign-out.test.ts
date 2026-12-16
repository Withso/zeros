// @vitest-environment jsdom
// Sign out of a Zeros server (Cust-MCP-Accounts #2) holds the page's one
// sign-in slot until it finishes: a sign-in started meanwhile could finish
// first and then lose its new grant to the late sign-out.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cloud = vi.hoisted(() => ({ release: () => {}, started: 0 }));
vi.mock("../mcp-cloud-api", async (original) => ({
  ...await original<typeof import("../mcp-cloud-api")>(),
  signOutCloudMcp: vi.fn(() => new Promise<void>((done) => { cloud.release = done; })),
  startCloudMcpAuth: vi.fn(async () => { cloud.started += 1; throw new Error("not in this test"); }),
}));
vi.mock("../../../platform/app", async (original) => ({ ...await original<typeof import("../../../platform/app")>(), shellOpenUrl: vi.fn(async () => {}) }));

const { useMcpSignIn } = await import("../customize/mcp-sign-in");
type Hook = ReturnType<typeof useMcpSignIn>;

let host: HTMLDivElement;
let root: Root;
let hook: Hook;
function Probe() { hook = useMcpSignIn(true); return null; }

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  cloud.started = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(Probe)));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("signing out of a Zeros server", () => {
  it("is busy until the sign-out finishes, and starts no sign-in meanwhile", async () => {
    const target = { kind: "cloud" as const, key: "cloud:linear", name: "linear", ownerKey: "owner", extension: { id: "x", config: { name: "linear" } } as never };
    let out!: Promise<void>;
    await act(async () => { out = hook.signOut(target); });
    expect(hook.busy).toBe(true);
    await act(async () => { await hook.signIn(target); });
    expect(cloud.started).toBe(0);
    await act(async () => { cloud.release(); await out; });
    expect(hook.busy).toBe(false);
  });
});
