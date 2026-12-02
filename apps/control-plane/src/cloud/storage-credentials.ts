import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { z } from "zod";
import type { PreviewDevelopmentIdentity } from "../development-environment.js";

const GATEWAY = "https://internal.zeros.build/dev-preview-storage";
const REFRESH_MARGIN_MS = 60_000;
const SIGNING_MARGIN_MS = 5_000;
const sessionResponse = z.object({
  accessKeyId: z.string().trim().min(1),
  secretAccessKey: z.string().trim().min(1),
  sessionToken: z.string().trim().min(1),
  expiresAt: z.iso.datetime({ offset: true }),
});
type Session = Omit<z.infer<typeof sessionResponse>, "expiresAt"> & { expiration: Date };
type StorageLocation = { endpoint: string; bucket: string };
export type StaticCloudStorage = StorageLocation & { accessKeyId: string; secretAccessKey: string };
export type PreviewCloudStorage = StorageLocation & { credentialProvider: (minLifetimeMs?: number) => Promise<Session> };
export type CloudStorage = StaticCloudStorage | PreviewCloudStorage;

export function previewStorageCredentials(identity: PreviewDevelopmentIdentity, proof: string,
  purpose: "runtime" | "checkpoints", request: typeof fetch = fetch): PreviewCloudStorage["credentialProvider"] {
  let cached: Session | undefined;
  let pending: Promise<Session> | undefined;
  return async (minLifetimeMs = 0) => {
    if (cached && cached.expiration.getTime() - Date.now() > Math.max(REFRESH_MARGIN_MS, minLifetimeMs)) return cached;
    pending ??= Promise.resolve().then(async () => {
      try {
        const response = await request(GATEWAY, {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
          headers: { Authorization: `Bearer ${proof}`, "Content-Type": "application/json" },
          body: JSON.stringify({ id: identity.id, lease: identity.lease, purpose }),
        });
        if (!response.ok) throw new Error();
        const { expiresAt, ...keys } = sessionResponse.parse(await response.json());
        const expiration = new Date(expiresAt);
        if (expiration.getTime() - Date.now() <= SIGNING_MARGIN_MS + 1000) throw new Error();
        return (cached = { ...keys, expiration });
      } catch {
        throw new Error("Preview storage credentials unavailable");
      } finally {
        pending = undefined;
      }
    });
    return pending;
  };
}

export function cloudStorageClient(store: CloudStorage, maxAttempts?: number): S3Client {
  return new S3Client({ region: "auto", endpoint: store.endpoint, forcePathStyle: true, ...(maxAttempts !== undefined ? { maxAttempts } : {}),
    credentials: "credentialProvider" in store ? () => store.credentialProvider()
      : { accessKeyId: store.accessKeyId, secretAccessKey: store.secretAccessKey } });
}

export async function presignCloudStorage(client: S3Client, command: GetObjectCommand | PutObjectCommand,
  ttl: number, store: Pick<CloudStorage, "bucket"> | CloudStorage, minTtl = 1) {
  if (!("credentialProvider" in store)) return getSignedUrl(client, command, { expiresIn: ttl });
  const session = await store.credentialProvider(minTtl * 1000 + SIGNING_MARGIN_MS);
  const signingDate = new Date();
  const expiresIn = Math.min(ttl, Math.floor((session.expiration.getTime() - signingDate.getTime() - SIGNING_MARGIN_MS) / 1000));
  if (expiresIn < minTtl) throw new Error("Preview storage credentials expire too soon");
  // Bind the TTL and signature to the same session, even if another request refreshes it.
  const signer = new S3Client({ region: "auto", endpoint: store.endpoint, forcePathStyle: true, credentials: session });
  try { return await getSignedUrl(signer, command, { signingDate, expiresIn }); }
  finally { signer.destroy(); }
}
