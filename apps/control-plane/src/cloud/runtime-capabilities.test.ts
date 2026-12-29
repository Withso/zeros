import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import type { S3Client } from "@aws-sdk/client-s3";
import { activeRuntimeQualification, readInstalledRuntimeCapabilities, readRuntimeCapabilities, runtimeCapabilitiesKey } from "./runtime-capabilities.js";
import { wakeRuntimeFeature } from "./wake-runtime-feature.js";
import * as storage from "./runtime-source.js";
import type { RuntimeCanaryAdmission } from "./runtime-canary.js";

const store = { endpoint: "https://storage.example.test", bucket: "fixture", accessKeyId: "fixture", secretAccessKey: "fixture" };
const record = { version: 1, sha256: "a".repeat(64), sourceSha256: "b".repeat(64), commit: "c".repeat(40), features: ["acting-user-v1", "sync-context-v1"] };
const release = { version: 1 as const, sha256: record.sha256, sourceSha256: record.sourceSha256, sourceSha: record.commit,
  qualification: { channel: "alpha" as const, runId: "123", runAttempt: 1, completedAt: "2026-01-01T00:00:00Z", receiptSha256: "d".repeat(64), deleted: true as const } };
const missing = { $metadata: { httpStatusCode: 404 } };
const preview = { kind: "preview" as const, id: "a1234567", slot: "zd-a1234567", lease: "12345678abcd", commit: record.commit };
const previewKey = `cloud-v2/runtime/zeros-dev-a1234567-12345678abcd/${record.sha256}.tar.gz`;
afterEach(() => vi.restoreAllMocks());
function client(value: unknown = record, error?: unknown, headError?: unknown) {
  return { send: vi.fn(async command => {
    if (command.constructor.name === "HeadObjectCommand") { if (headError) throw headError; return { ContentLength: 123 }; }
    if (error) throw error;
    return { Body: Readable.from([Buffer.from(JSON.stringify(value))]) };
  }), destroy: vi.fn() } as unknown as S3Client;
}

it("binds a capability record to the exact archive and requires the archive to exist", async () => {
  const c = client();
  expect(await readRuntimeCapabilities(record.sha256, store, c)).toEqual(record);
  expect(vi.mocked(c.send).mock.calls.map(([command]) => command.input)).toEqual([
    { Bucket: "fixture", Key: runtimeCapabilitiesKey(record.sha256) },
    { Bucket: "fixture", Key: `cloud-v2/runtime/${record.sha256}.tar.gz` },
  ]);
  expect(await readRuntimeCapabilities(record.sha256, store, client(record, missing))).toBeNull();
  expect(await readRuntimeCapabilities(record.sha256, store, client(record, undefined, missing))).toBeNull();
  await expect(readRuntimeCapabilities(record.sha256, store, client({ ...record, sha256: "e".repeat(64) }))).rejects.toMatchObject({ status: 503 });
  await expect(readRuntimeCapabilities(record.sha256, store, client(record, new Error("offline")))).rejects.toMatchObject({ status: 503 });
});

it.each([[], ["acting-user-v1"], ["sync-context-v1"]].map(features => [features]))("never falls back to legacy for a missing capability: %j", async features => {
  vi.spyOn(storage, "runtimeStorageClient").mockReturnValue(client({ ...record, features }));
  await expect(activeRuntimeQualification("development", { ...record, store })()).rejects.toMatchObject({ code: features.length ? "worker_update_required" : "worker_runtime_unavailable" });
});

function previewClient(features: string | undefined, metadata: Record<string, string> = {}) {
  const send = vi.fn(async (command: { constructor: { name: string }; input: { Bucket?: string; Key?: string } }) => {
    if (command.constructor.name !== "HeadObjectCommand" || command.input.Key !== previewKey) throw missing;
    return { ContentLength: 123, Metadata: { sha256: record.sha256, commit: record.commit,
      "source-sha256": record.sourceSha256, "worker-features-v1": features, ...metadata } };
  });
  const archiveStore = { endpoint: store.endpoint, bucket: store.bucket, credentialProvider: vi.fn() };
  const factory = vi.spyOn(storage, "runtimeStorageClient").mockReturnValue({ send, destroy: vi.fn() } as unknown as S3Client);
  const qualify = activeRuntimeQualification("development", { ...record, store: archiveStore }, preview);
  return { qualify, send, archiveStore, factory };
}

it("admits a preview worker with both required capabilities from its lease-owned archive", async () => {
  const { qualify, send, factory, archiveStore } = previewClient("acting-user-v1,sync-context-v1");
  expect(await qualify()).toEqual(record);
  expect(factory).toHaveBeenCalledWith(archiveStore);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[0].input).toEqual({ Bucket: "fixture", Key: previewKey });
});

it.each(["acting-user-v1", "sync-context-v1", undefined])("refuses a preview worker with incomplete capabilities (%s)", async features => {
  const { qualify, send } = previewClient(features);
  await expect(qualify()).rejects.toMatchObject({ code: "worker_update_required" });
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[0].input.Key).toBe(previewKey);
});

it.each([{ commit: "d".repeat(40) }, { sha256: "e".repeat(64) }])("refuses preview capability metadata for a different archive or commit", async metadata => {
  const { qualify } = previewClient("acting-user-v1,sync-context-v1", metadata);
  await expect(qualify()).rejects.toMatchObject({ code: "worker_runtime_unavailable" });
});

it("does not use another archive to qualify a missing preview pin", async () => {
  const { qualify, send } = previewClient("acting-user-v1,sync-context-v1");
  const sha256 = "f".repeat(64);
  await expect(qualify(undefined, sha256)).rejects.toMatchObject({ code: "worker_update_required" });
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[0].input.Key).toBe(previewKey.replace(record.sha256, sha256));
});

it("requires the completed release to name the exact archive and source on hosted channels", async () => {
  vi.spyOn(storage, "runtimeStorageClient").mockImplementation(() => client());
  for (const channel of ["alpha", "production", undefined]) {
    await expect(activeRuntimeQualification(channel, { ...record, store })()).rejects.toMatchObject({ code: "worker_update_required" });
    for (const wrong of [{ sha256: "e".repeat(64) }, { sourceSha: "e".repeat(40) }, { sourceSha256: "e".repeat(64) }])
      await expect(activeRuntimeQualification(channel, { ...record, store, release: { ...release, ...wrong } })()).rejects.toMatchObject({ code: "worker_update_required" });
    expect(await activeRuntimeQualification(channel, { ...record, store, release })()).toEqual(record);
  }
  expect(await activeRuntimeQualification("development", { ...record, store })()).toEqual(record);
});

it("lets only a verified Alpha canary's exact unexpired candidate replace the release receipt", async () => {
  vi.spyOn(storage, "runtimeStorageClient").mockImplementation(() => client());
  const grant = { runtimeSha256: record.sha256, sourceSha: record.commit, exp: Math.floor(Date.now() / 1000) + 60 } as RuntimeCanaryAdmission;
  const qualify = activeRuntimeQualification("alpha", { ...record, store });
  expect(await qualify(grant)).toEqual(record);
  for (const wrong of [{ runtimeSha256: "e".repeat(64) }, { sourceSha: "e".repeat(40) }, { exp: 1 }])
    await expect(qualify({ ...grant, ...wrong })).rejects.toMatchObject({ status: expect.any(Number) });
  for (const channel of ["development", "production"])
    await expect(activeRuntimeQualification(channel, { ...record, store })(grant)).rejects.toMatchObject({ code: "worker_update_required" });
});

it("does not cache an absent or unavailable record and coalesces a known immutable pin", async () => {
  const factory = vi.spyOn(storage, "runtimeStorageClient").mockReturnValueOnce(client(record, missing)).mockReturnValueOnce(client(record, new Error("offline"))).mockReturnValue(client());
  const qualify = activeRuntimeQualification("development", { ...record, store });
  await expect(qualify()).rejects.toMatchObject({ status: 409 });
  await expect(qualify()).rejects.toMatchObject({ status: 503 });
  expect(await Promise.all([qualify(), qualify()])).toEqual([record, record]);
  expect(factory).toHaveBeenCalledTimes(3);
});

it("qualifies the selected development pin after a repin without changing a running server's config", async () => {
  const next = { ...record, sha256: "e".repeat(64), sourceSha256: "f".repeat(64), commit: "a".repeat(40) };
  const factory = vi.spyOn(storage, "runtimeStorageClient").mockReturnValueOnce(client()).mockReturnValueOnce(client(next));
  const qualify = activeRuntimeQualification("development", { ...record, store });
  expect(await qualify()).toEqual(record);
  expect(await qualify(undefined, next.sha256)).toEqual(next);
  expect(await qualify(undefined, record.sha256)).toEqual(record);
  expect(factory).toHaveBeenCalledTimes(2);
});

it("never accepts a development pin override on a hosted channel", async () => {
  const factory = vi.spyOn(storage, "runtimeStorageClient").mockImplementation(() => client());
  for (const channel of ["alpha", "production", undefined])
    await expect(activeRuntimeQualification(channel, { ...record, store, release })(undefined, record.sha256)).rejects.toMatchObject({ code: "worker_update_required" });
  expect(factory).not.toHaveBeenCalled();
});

it("requires explicit speed support in every possible wake archive and retries unavailable evidence", async () => {
  const runtime = { sha256: "new", previousSha256: "old" }, feature = "prompt-speed-v1";
  for (const missing of ["old", "new"]) {
    const ready = wakeRuntimeFeature(runtime, async pin => pin === missing ? [] : [feature], feature);
    expect(await ready()).toBe(false);
  }
  const read = vi.fn(async (_pin: string) => [feature]).mockRejectedValueOnce(new Error("offline"));
  const ready = wakeRuntimeFeature(runtime, read, feature);
  expect(await ready()).toBeUndefined();
  expect(await ready()).toBe(true);
  expect(await ready()).toBe(true);
  expect(read).toHaveBeenCalledTimes(4);
});

it("verifies a runtime already installed after archive cleanup, without relaxing download qualification", async () => {
  const cleaned = client(record, undefined, missing);
  expect(await readInstalledRuntimeCapabilities(record.sha256, store, cleaned)).toEqual(record);
  expect(cleaned.send).toHaveBeenCalledTimes(1);
  expect(await readRuntimeCapabilities(record.sha256, store, cleaned)).toBeNull();
  await expect(readInstalledRuntimeCapabilities("d".repeat(64), store, client())).rejects.toMatchObject({ status: 503 });
  expect(await readInstalledRuntimeCapabilities(record.sha256, store, client(record, missing))).toBeNull();
});
