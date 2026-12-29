import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CloudWorker } from "../worker";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";
import { CLIENT_A, FakeRelay, browserFrame, config } from "./worker-fixtures";

const workers: CloudWorker[] = [];
afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
async function fixture(resume = false) {
  const files = await repositoryFixture();
  const relay = new FakeRelay(), intervals = vi.spyOn(globalThis, "setInterval");
  const worker = new CloudWorker({ directory: files.state, transport: relay, prepareCheckout: async () => {}, drivers: {},
    workspaceServices: { watch: false, lookupPr: async () => ({ prNumber: null, prState: null, prUrl: null }) } });
  workers.push(worker);
  worker.start();
  const heartbeat = intervals.mock.calls.find(([, delay]) => delay === 55_000)![0] as () => void;
  await relay.receive({ ...config, workspace: files.scope.workspace });
  await relay.receive({ t: "open", clientId: CLIENT_A, ...(resume ? { attachmentResume: true as const } : {}) });
  const params = { attachmentId: "large", filename: "clip.mp4", mimeType: "video/mp4", uploadId: "upload", totalBytes: 500_000_000, offset: 0, base64: "AQID" };
  async function write(extra: Record<string, unknown> = {}) {
    const request = browserFrame("WORKSPACE_REQUEST", { op: "attachment.write", params: { ...params, ...extra } });
    await relay.request(CLIENT_A, request);
    return relay.response(request.id);
  }
  return { ...files, relay, worker, heartbeat, write };
}

it("fences adoption during a background upload without keeping the machine awake", async () => {
  const { relay, heartbeat, write, worker } = await fixture();
  expect(await write()).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { pending: true, bytes: 3 } });
  const busy = () => relay.frames.filter(frame => frame.t === "idle" && !frame.idle).length;
  expect(worker.runtimeCensus.attachments).toBe(true);
  expect(busy()).toBe(0);
  heartbeat();
  expect(busy()).toBe(0);
  await write({ abort: true, base64: "" });
  expect(worker.runtimeCensus.attachments).toBe(false);
  expect(relay.frames.filter(frame => frame.t === "idle").at(-1)).toEqual({ t: "idle", idle: true });
});

it("retires private partial files before acknowledging workspace Stop", async () => {
  const { state, root, relay, write } = await fixture();
  expect(await write()).toMatchObject({ type: "WORKSPACE_RESPONSE" });
  expect(await readdir(join(state, "attachment-uploads"))).toHaveLength(1);
  const stop = { t: "stop", id: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa" };
  await relay.receive(stop);
  expect(relay.frames).toContainEqual({ t: "stop-ack", id: stop.id });
  expect(await readdir(join(state, "attachment-uploads"))).toEqual([]);
  expect(await readdir(root)).not.toContain(".context");
});

it("only accepts resumable writes on negotiated sockets and expires them without extension by probes", async () => {
  const resume = { sha256: "a".repeat(64) };
  const probe = { base64: undefined, resume: { ...resume, probe: true } };
  expect(await (await fixture()).write(probe)).toMatchObject({ type: "WORKSPACE_ERROR" });
  const { write, worker } = await fixture(true);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  expect(await write({ base64: undefined, resume: { ...resume, chunk: "AQID" } })).toMatchObject({ result: { bytes: 3 } });
  expect(worker.runtimeCensus.attachments).toBe(true);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(worker.runtimeCensus.attachments).toBe(false);
  expect(await write(probe)).toMatchObject({ result: { bytes: 3 } });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await write({ offset: 3, base64: undefined, resume: { ...resume, chunk: "BA==" } })).toMatchObject({ result: { bytes: 4 } });
  await vi.advanceTimersByTimeAsync(24 * 60 * 60_000 - 1);
  expect(await write(probe)).toMatchObject({ result: { bytes: 4 } });
  await vi.advanceTimersByTimeAsync(1);
  expect(await write(probe)).toMatchObject({ result: { bytes: 0 } });
});

it("reclaims partials in unused repository state before the first new upload", async () => {
  const { state, write } = await fixture();
  const dir = join(state, "repositories", "2", "attachment-uploads");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "upload-00000000-0000-4000-8000-000000000000.part"), "old");
  expect(await write()).toMatchObject({ result: { bytes: 3 } });
  expect(await readdir(dir)).toEqual([]);
});
