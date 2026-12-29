import { GetObjectCommand, HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { z } from "zod";
import { HttpError } from "../authz.js";
import type { PreviewDevelopmentIdentity } from "../development-environment.js";
import { cloudV2PreviewResourceScope } from "./resource-names.js";
import { runtimeObjectMissing, runtimeStorageClient } from "./runtime-source.js";
import { cloudV2RuntimeKey, type CloudV2RuntimeStore } from "./runtime.js";
import type { CloudStorage } from "./storage-credentials.js";
import { RuntimeReleaseSchema, type RuntimeRelease } from "./runtime-release.js";
import type { RuntimeCanaryAdmission } from "./runtime-canary.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const WorkerCapabilitiesSchema = z.object({
  version: z.literal(1),
  features: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,63}$/)).min(1).max(128)
    .refine(values => values.every((value, index) => index === 0 || values[index - 1]! < value)),
}).strict();
export const RuntimeCapabilitiesSchema = WorkerCapabilitiesSchema.extend({
  sha256: digest, sourceSha256: digest, commit: z.string().regex(/^[a-f0-9]{40}$/),
}).strict();
export type RuntimeCapabilities = z.infer<typeof RuntimeCapabilitiesSchema>;
export const runtimeCapabilitiesKey = (sha256: string) => `cloud-v2/runtime/capabilities/${digest.parse(sha256)}.json`;
export type RuntimeCapabilitiesClient = {
  send(command: GetObjectCommand | HeadObjectCommand | PutObjectCommand, options?: { abortSignal?: AbortSignal }): Promise<unknown>;
};
type RuntimeObject = { Body?: AsyncIterable<Uint8Array>; ContentLength?: number; Metadata?: Record<string, string> };

async function headRuntimeArchive(sha256: string, bucket: string, client: RuntimeCapabilitiesClient,
  request?: { abortSignal: AbortSignal }, previewScope?: string) {
  const Key = cloudV2RuntimeKey(sha256, previewScope);
  const archive = await client.send(new HeadObjectCommand({ Bucket: bucket, Key }), request) as RuntimeObject;
  if (!archive.ContentLength || archive.ContentLength > 1024 ** 3) throw new Error();
  return archive;
}

export async function readRuntimeCapabilities(sha256: string, store: CloudStorage, provided?: RuntimeCapabilitiesClient,
  signal?: AbortSignal, preview?: PreviewDevelopmentIdentity): Promise<RuntimeCapabilities | null> {
  return readCapabilities(sha256, store, provided, signal, preview, true);
}

/** An installed release needs its immutable, digest-bound feature record even after archive cleanup.
 * Downloads, qualification and preview leases still require the archive. */
export function readInstalledRuntimeCapabilities(sha256: string, store: CloudStorage, provided?: RuntimeCapabilitiesClient,
  signal?: AbortSignal): Promise<RuntimeCapabilities | null> {
  return readCapabilities(sha256, store, provided, signal, undefined, false);
}

async function readCapabilities(sha256: string, store: CloudStorage, provided: RuntimeCapabilitiesClient | undefined,
  signal: AbortSignal | undefined, preview: PreviewDevelopmentIdentity | undefined, requireArchive: boolean): Promise<RuntimeCapabilities | null> {
  const owned = provided ? undefined : runtimeStorageClient(store), client = provided ?? owned!;
  const request = signal ? { abortSignal: signal } : undefined;
  try {
    if (preview) {
      // The Dev storage grant allows only the published archive. Qualification
      // uses its immutable metadata under that same lease instead of a sidecar.
      const { Metadata } = await headRuntimeArchive(sha256, store.bucket, client, request, cloudV2PreviewResourceScope(preview));
      const features = Metadata?.["worker-features-v1"];
      if (!features) return null;
      if (Metadata.sha256 !== sha256 || Metadata.commit !== preview.commit) throw new Error();
      return RuntimeCapabilitiesSchema.parse({
        version: 1, sha256, commit: preview.commit, sourceSha256: Metadata["source-sha256"],
        features: features.split(","),
      });
    }
    const object = await client.send(new GetObjectCommand({ Bucket: store.bucket, Key: runtimeCapabilitiesKey(sha256) }), request) as RuntimeObject;
    if (!object.Body || (object.ContentLength ?? 0) > 16_384) throw new Error();
    const parts: Buffer[] = []; let bytes = 0;
    for await (const chunk of object.Body as AsyncIterable<Uint8Array>) {
      bytes += chunk.length; if (bytes > 16_384) throw new Error(); parts.push(Buffer.from(chunk));
    }
    const record = RuntimeCapabilitiesSchema.parse(JSON.parse(Buffer.concat(parts).toString("utf8")));
    if (record.sha256 !== sha256) throw new Error();
    if (requireArchive) await headRuntimeArchive(sha256, store.bucket, client, request);
    return record;
  } catch (error) {
    if (runtimeObjectMissing(error)) return null;
    throw new HttpError(503, "worker_runtime_unavailable", "Worker capabilities could not be verified");
  } finally { owned?.destroy(); }
}

/** A stored archive can predate its capability index. Ensure the index on every
 * publication, then verify what admission will read before advertising it. */
export async function ensureRuntimeCapabilities(artifact: Omit<RuntimeCapabilities, "version">, store: CloudV2RuntimeStore,
  client: RuntimeCapabilitiesClient, signal?: AbortSignal): Promise<RuntimeCapabilities> {
  const { sha256, sourceSha256, commit, features } = RuntimeCapabilitiesSchema.parse({ version: 1, ...artifact });
  const bytes = Buffer.from(JSON.stringify({ version: 1, sha256, sourceSha256, commit, features }));
  try {
    await client.send(new PutObjectCommand({ Bucket: store.bucket, Key: runtimeCapabilitiesKey(sha256), Body: bytes,
      ContentLength: bytes.length, ContentType: "application/json", CacheControl: "public,max-age=31536000,immutable", IfNoneMatch: "*" }),
    signal ? { abortSignal: signal } : undefined);
  } catch (error) {
    if ((error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode !== 412) throw error;
  }
  const record = await readRuntimeCapabilities(sha256, store, client, signal);
  if (!record || record.sourceSha256 !== sourceSha256 || record.commit !== commit || JSON.stringify(record.features) !== JSON.stringify(features))
    throw new Error("Runtime capabilities do not match the checked archive");
  return record;
}

const unavailable = () => new HttpError(409, "worker_update_required", "Update the qualified worker before creating shared workspaces");

/** A signed release canary substitutes only for its not-yet-earned release
 * receipt. Its create scope and one-use grant are checked by the create path. */
export function activeRuntimeQualification(channel: string | undefined,
  runtime: { sha256: string; release?: RuntimeRelease; store: CloudStorage }, preview?: PreviewDevelopmentIdentity) {
  const records = new Map<string, Promise<RuntimeCapabilities | null>>();
  return async (canary?: RuntimeCanaryAdmission, developmentSha256?: string): Promise<RuntimeCapabilities> => {
    if (developmentSha256 !== undefined && channel !== "development") throw unavailable();
    const sha256 = canary?.runtimeSha256 ?? developmentSha256 ?? runtime.sha256;
    let pending = records.get(sha256);
    if (!pending) {
      pending = readRuntimeCapabilities(sha256, runtime.store, undefined, undefined, preview);
      if (records.size >= 16) records.delete(records.keys().next().value!);
      records.set(sha256, pending);
    }
    let record: RuntimeCapabilities | null;
    try { record = await pending; } catch (error) { records.delete(sha256); throw error; }
    if (!record) { records.delete(sha256); throw unavailable(); }
    if (!record.features.includes("acting-user-v1") || !record.features.includes("sync-context-v1")) throw unavailable();
    if (canary) {
      if (channel !== "alpha" || canary.runtimeSha256 !== record.sha256 || canary.sourceSha !== record.commit || canary.exp * 1000 <= Date.now())
        throw unavailable();
    } else if (channel !== "development") {
      const release = RuntimeReleaseSchema.safeParse(runtime.release);
      if (!release.success || release.data.sha256 !== record.sha256 || release.data.sourceSha !== record.commit || release.data.sourceSha256 !== record.sourceSha256)
        throw unavailable();
    }
    return record;
  };
}
