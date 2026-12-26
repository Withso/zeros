import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DESIGN_PREVIEW_JOBS_CAPABILITY, DESIGN_THUMBNAILS_CAPABILITY } from "@zeros/protocol/design-capture";
import type { DesignPreviewDemand } from "../state/design-frame-previews";

const CLOUD = "cloud://00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002";
const version = (index: number) => index.toString(16).padStart(24, "0");

type Message = { op: string; params: { workspaceId: string; frame?: string; frames?: Array<{ file: string; sourceVersion: string }> } };
const engine = vi.hoisted(() => ({
  capabilities: new Set<string>(), listeners: new Set<() => void>(),
  requests: [] as Message[], answer: null as null | ((message: Message) => Promise<unknown>),
}));
const bridge = {
  supportsEngineCapability: (capability: string) => engine.capabilities.has(capability),
  request: async (message: Message) => {
    engine.requests.push(message);
    return { type: "WORKSPACE_RESPONSE", result: await engine.answer!(message) };
  },
};
vi.mock("../../../platform/bridge/active-bridge", async (original) => ({ ...await original<object>(), getActiveBridge: () => bridge }));
const auth = vi.hoisted(() => ({ user: undefined as { sub: string } | null | undefined, listeners: new Set<(user: { sub: string } | null) => void>() }));
vi.mock("../../auth/auth-store", async (original) => ({ ...await original<object>(), getStoredAuthUser: () => auth.user,
  onStoredIdentityChange: (listener: (user: { sub: string } | null) => void) => { auth.listeners.add(listener); return () => auth.listeners.delete(listener); } }));
const signIn = (user: { sub: string } | null) => { auth.user = user; for (const listener of auth.listeners) listener(user); };
vi.mock("../../../platform/git", async (original) => ({ ...await original<object>(), designPreview: async (...args: unknown[]) => {
  const { bridgeDesignPreview } = await import("../../../platform/bridge/design-bridge");
  return (bridgeDesignPreview as (...args: unknown[]) => unknown)(bridge, ...args);
} }));
vi.mock("../../../platform/bridge/direct-design-engine", async (original) => ({ ...await original<object>(), subscribeCloudDesignEngine: (listener: () => void) => { engine.listeners.add(listener); } }));
vi.mock("../../../state/cloud-workspace-catalog", async (original) => ({ ...await original<object>(), canBackgroundSyncCloudWorkspace: () => true }));

const PNG = "iVBORw0KGgo=";
const picture = (file: string, sourceVersion: string) => ({ file, sourceVersion, mimeType: "image/png", width: 128, height: 80, data: PNG });
const drawn = async (message: Message) => message.op === "design.thumbnails.render"
  ? { pipeline: "batch-v1", pictures: message.params.frames!.map(({ file, sourceVersion }) => picture(file, sourceVersion)), stale: [], failed: [], deferred: [] }
  : message.op === "design.preview.cancel" ? { settled: true }
  : { sourceVersion: version(Number(message.params.frame!.match(/\d+/)![0])), theme: null, mimeType: "image/png", width: 128, height: 80, data: PNG };

const SCOPE = `cloud:${createHash("sha256").update("person").digest("hex").slice(0, 32)}`;

/** A canvas of the shared editor asking for its page's pictures, nearest first. */
async function canvas(count: number, near: number, owner = { scope: SCOPE, workspaceId: CLOUD, directoryId: "design_directory" }) {
  vi.resetModules();
  const { designFramePreviews } = await import("../state/use-design-frame-previews");
  const demand: DesignPreviewDemand = { owner, theme: null, items: Array.from({ length: count }, (_, index) =>
    ({ file: `f${index}.html`, sourceVersion: version(index), level: "thumbnail" as const, live: false, ...(index < near ? {} : { near: false }) })) };
  designFramePreviews.setDemand({}, demand);
  const refresh = () => { designFramePreviews.resume(); };
  await vi.waitFor(() => { refresh(); expect(engine.requests.length).toBeGreaterThan(0); });
  return { refresh, pictured: () => demand.items.filter(({ file, sourceVersion, level }) =>
    designFramePreviews.picture({ owner, theme: null, file, sourceVersion, level })).length };
}
const asked = (op: string) => engine.requests.filter((message) => message.op === op);

beforeEach(() => {
  engine.capabilities = new Set([DESIGN_THUMBNAILS_CAPABILITY, DESIGN_PREVIEW_JOBS_CAPABILITY]);
  engine.listeners.clear();
  engine.requests = [];
  engine.answer = drawn;
  auth.listeners.clear();
  auth.user = { sub: "person" };
});
afterEach(() => { vi.useRealTimers(); });

it("pictures a whole cloud page in groups, far frames too", async () => {
  const page = await canvas(150, 4);
  await vi.waitFor(() => expect(page.pictured()).toBe(150));
  expect(asked("design.preview")).toEqual([]);
  expect(asked("design.thumbnails.render").length).toBeLessThanOrEqual(6);
  expect(asked("design.thumbnails.render").every((message) => message.params.workspaceId === CLOUD)).toBe(true);
});

it("asks a cloud machine that draws no groups for one near frame at a time, and for the page once it says it does", async () => {
  engine.capabilities.clear();
  const page = await canvas(150, 1);
  await vi.waitFor(() => expect(page.pictured()).toBe(1));
  page.refresh();
  expect(engine.requests.map((message) => message.op)).toEqual(["design.preview"]);
  engine.capabilities.add(DESIGN_THUMBNAILS_CAPABILITY).add(DESIGN_PREVIEW_JOBS_CAPABILITY);
  for (const listener of engine.listeners) listener();
  await vi.waitFor(() => expect(page.pictured()).toBe(150));
  expect(asked("design.preview")).toHaveLength(1);
});

it("pauses the page when the connection to the machine breaks, and no frame uses up its attempts", async () => {
  engine.answer = async () => { throw new Error("Direct Design connection unavailable."); };
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  const page = await canvas(150, 4);
  // Lost at the start and after 15, 45 and 105 seconds.
  await vi.advanceTimersByTimeAsync(110_000);
  // No frame falls back to a request of its own over the same connection.
  expect(asked("design.preview")).toEqual([]);
  expect(asked("design.thumbnails.render").length).toBeGreaterThan(4);
  expect(asked("design.thumbnails.render").length).toBeLessThanOrEqual(5 * 4);
  engine.answer = drawn;
  await vi.advanceTimersByTimeAsync(121_000);
  await vi.waitFor(() => expect(page.pictured()).toBe(150));
});

it("waits longer after each lost connection in a row, and starts over once a picture arrived", async () => {
  const lost = async () => { throw new Error("Direct Design connection unavailable."); };
  engine.answer = lost;
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const page = await canvas(150, 4);
  /** Seconds until the page asks again. */
  const pause = async () => {
    // Groups already in line still leave right after a loss.
    await vi.advanceTimersByTimeAsync(1_000);
    const before = engine.requests.length;
    let seconds = 1;
    while (engine.requests.length === before && seconds < 300) { await vi.advanceTimersByTimeAsync(1_000); seconds++; }
    return seconds;
  };
  const pauses = [await pause(), await pause(), await pause(), await pause(), await pause()];
  expect(pauses.map((seconds) => Math.round(seconds / 15))).toEqual([1, 2, 4, 8, 8]);
  let answered = 0;
  engine.answer = async (message) => answered++ ? lost() : drawn(message);
  await pause();
  expect(page.pictured()).toBeGreaterThan(0);
  expect(Math.round(await pause() / 15)).toBe(1);
});

it("still pictures a Local page in groups", async () => {
  const page = await canvas(150, 4, { scope: "local", workspaceId: "local-workspace", directoryId: "design_directory" });
  await vi.waitFor(() => expect(page.pictured()).toBe(150));
  expect(asked("design.preview")).toEqual([]);
});

it("pictures a cloud page once its person is signed in, keeps it when their name changes, and drops it when they leave", async () => {
  auth.user = undefined;
  vi.resetModules();
  const { designFramePreviews } = await import("../state/use-design-frame-previews");
  const owner = { scope: SCOPE, workspaceId: CLOUD, directoryId: "design_directory" };
  const target = { owner, theme: null, file: "f0.html", sourceVersion: version(0), level: "thumbnail" as const };
  const show = () => designFramePreviews.setDemand({}, { owner, theme: null, items: [{ file: target.file, sourceVersion: target.sourceVersion, level: target.level, live: false }] });
  show();
  designFramePreviews.resume();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(engine.requests).toEqual([]);

  signIn({ sub: "person" });
  await vi.waitFor(() => { show(); designFramePreviews.resume(); expect(designFramePreviews.picture(target)).toBeTruthy(); });
  signIn({ sub: "person", name: "Another name" } as { sub: string });
  expect(designFramePreviews.picture(target)).toBeTruthy();
  signIn(null);
  expect(designFramePreviews.picture(target)).toBeFalsy();
});
