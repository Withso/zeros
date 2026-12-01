import { afterEach, expect, it, vi } from "vitest";
import type { PreviewDevelopmentIdentity } from "../development-environment.js";
import { cloudV2CheckpointStorage } from "./checkpoint.js";
import { cloudV2Runtime } from "./runtime.js";
import { cloudStorageClient, previewStorageCredentials } from "./storage-credentials.js";

const identity: PreviewDevelopmentIdentity = { kind: "preview", id: "ab12cd34", lease: "0123456789ab", slot: "zd-1", commit: "a".repeat(40) };
const proof = "b".repeat(64);
const location = { endpoint: "https://storage.example.test", bucket: "dev-fixture" };
const scope = "zeros-dev-ab12cd34-0123456789ab";
const sha256 = "a".repeat(64);
const expiration = (ms: number) => new Date(Date.now() + ms).toISOString();
const session = (key: string, ms = 120_000) => Response.json({
  accessKeyId: key, secretAccessKey: "synthetic", sessionToken: `token-${key}`, expiresAt: expiration(ms),
});

afterEach(() => vi.useRealTimers());

it("isolates the gateway requests and signs both kinds of object with their own expiring session", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const request = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
    const purpose = JSON.parse(String(init?.body)).purpose;
    return session(purpose, purpose === "runtime" ? 120_000 : 600_000);
  });
  const runtime = { ...location, credentialProvider: previewStorageCredentials(identity, proof, "runtime", request) };
  const checkpoints = { ...location, credentialProvider: previewStorageCredentials(identity, proof, "checkpoints", request) };
  const checkpointClient = cloudStorageClient(checkpoints);
  const storage = cloudV2CheckpointStorage(checkpointClient, checkpoints, scope);
  const workspace = "90df1864-7930-4dfb-b2ba-a086cd91c529";
  const objectName = "abcdef34-6757-4955-980f-f447edd79581.zck";
  const object = `cloud-v2/checkpoints/${workspace}/${objectName}`;
  try {
    const [archive, upload, download, credential] = await Promise.all([
      cloudV2Runtime(sha256, runtime, scope).url(), storage.uploadUrl(workspace, object),
      storage.downloadUrl(workspace, object), checkpointClient.config.credentials(),
    ]);
    expect(credential.accessKeyId).toBe("checkpoints");
    expect(request).toHaveBeenCalledTimes(2);
    for (const purpose of ["runtime", "checkpoints"]) {
      expect(request).toHaveBeenCalledWith("https://internal.zeros.build/dev-preview-storage", expect.objectContaining({
        method: "POST", redirect: "error", headers: { Authorization: `Bearer ${proof}`, "Content-Type": "application/json" },
        body: JSON.stringify({ id: identity.id, lease: identity.lease, purpose }),
      }));
    }
    for (const [raw, purpose, key] of [
      [archive, "runtime", `cloud-v2/runtime/${scope}/${sha256}.tar.gz`],
      [upload, "checkpoints", `cloud-v2/checkpoints/${scope}/${workspace}/${objectName}`],
      [download, "checkpoints", `cloud-v2/checkpoints/${scope}/${workspace}/${objectName}`],
    ]) {
      const url = new URL(raw!);
      expect(url.pathname).toBe(`/${location.bucket}/${key}`);
      expect(url.searchParams.get("X-Amz-Security-Token")).toBe(`token-${purpose}`);
      expect(url.searchParams.get("X-Amz-Expires")).toBe(purpose === "runtime" ? "115" : "595");
    }
  } finally { checkpointClient.destroy(); }
});

it("refreshes a checkpoint session before signing an upload that would outlive it", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const get = previewStorageCredentials(identity, proof, "checkpoints", vi.fn<typeof fetch>()
    .mockImplementationOnce(async () => session("download"))
    .mockImplementationOnce(async () => session("short"))
    .mockImplementationOnce(async () => session("upload", 600_000)));
  const checkpoints = { ...location, credentialProvider: get };
  const client = cloudStorageClient(checkpoints);
  const storage = cloudV2CheckpointStorage(client, checkpoints, scope);
  const workspace = "90df1864-7930-4dfb-b2ba-a086cd91c529";
  const object = `cloud-v2/checkpoints/${workspace}/abcdef34-6757-4955-980f-f447edd79581.zck`;
  try {
    await storage.downloadUrl(workspace, object);
    await expect(storage.uploadUrl(workspace, object)).rejects.toThrow("Preview storage credentials expire too soon");
    const url = new URL(await storage.uploadUrl(workspace, object));
    expect(url.searchParams.get("X-Amz-Security-Token")).toBe("token-upload");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("595");
  } finally { client.destroy(); }
});

it("coalesces refresh, retries safely after errors, and rejects incomplete or expired sessions", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const start = Date.now();
  const request = vi.fn<typeof fetch>()
    .mockImplementationOnce(async () => session("first"))
    .mockRejectedValueOnce(new Error("sensitive-provider-detail"))
    .mockImplementationOnce(async () => session("expired", -1000))
    .mockImplementationOnce(async () => Response.json({ accessKeyId: "incomplete" }))
    .mockImplementationOnce(async () => session("next"));
  const get = previewStorageCredentials(identity, proof, "runtime", request);
  await expect(Promise.all([get(), get()])).resolves.toMatchObject([{ accessKeyId: "first" }, { accessKeyId: "first" }]);
  vi.setSystemTime(start + 20_000);
  await expect(get()).resolves.toMatchObject({ accessKeyId: "first" });
  expect(request).toHaveBeenCalledTimes(1);
  vi.setSystemTime(start + 61_000);
  for (let attempt = 0; attempt < 3; attempt++) await expect(get()).rejects.toThrow(/^Preview storage credentials unavailable$/);
  await expect(Promise.all([get(), get()])).resolves.toMatchObject([{ accessKeyId: "next" }, { accessKeyId: "next" }]);
  expect(request).toHaveBeenCalledTimes(5);
});
