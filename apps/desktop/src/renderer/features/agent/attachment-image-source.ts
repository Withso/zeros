// ──────────────────────────────────────────────────────────
// Disk-backed transcript image sources
// ──────────────────────────────────────────────────────────
//
// Persisted messages carry only a workspace-relative attachment path. Visible
// pills acquire a short-lived blob URL here; exact-key consumers share one
// bounded read, and the URL is revoked when the final mounted consumer leaves.
// Full-resolution base64 is therefore transient bridge data, never transcript
// state. Legacy transcript data URLs are returned directly for compatibility.
// ──────────────────────────────────────────────────────────

import { useEffect, useState } from "react";
import { parseCloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { canReadCloudWorkspace, cloudWorkspaceDocument, subscribeCloudWorkspaces } from "../../state/cloud-workspace-catalog";

import {
  isAgentAttachmentDiskPath,
  readAgentAttachmentFile,
} from "./attachment-file-reader";

export interface AttachmentImageLease {
  source: Promise<string | null>;
  release(): void;
}

interface CacheEntry {
  refs: number;
  settled: boolean;
  value: string | null;
  source: Promise<string | null>;
}

type SourceLoader = (
  cwd: string,
  diskPath: string,
  attachmentId?: string,
) => Promise<string | null>;
type SourceReleaser = (source: string) => void;

export class AttachmentImageSourceCache {
  private readonly entries = new Map<string, CacheEntry>();

  constructor(
    private readonly load: SourceLoader,
    private readonly revoke: SourceReleaser,
  ) {}

  acquire(
    cwd: string,
    diskPath: string,
    attachmentId?: string,
    readinessKey = "",
  ): AttachmentImageLease {
    const key = `${cwd}\u0000${attachmentId ?? diskPath}\u0000${readinessKey}`;
    let entry = this.entries.get(key);
    if (!entry) {
      const created: CacheEntry = {
        refs: 0,
        settled: false,
        value: null,
        source: Promise.resolve(null),
      };
      created.source = this.load(cwd, diskPath, attachmentId)
        .catch(() => null)
        .then((source) => {
          created.settled = true;
          created.value = source;
          if (created.refs === 0) {
            if (this.entries.get(key) === created) this.entries.delete(key);
            if (source) this.revoke(source);
          }
          return source;
        });
      entry = created;
      this.entries.set(key, created);
    }
    entry.refs += 1;
    let released = false;
    return {
      source: entry.source,
      release: () => {
        if (released) return;
        released = true;
        entry!.refs = Math.max(0, entry!.refs - 1);
        if (
          entry!.refs === 0 &&
          entry!.settled &&
          this.entries.get(key) === entry
        ) {
          this.entries.delete(key);
          if (entry!.value) this.revoke(entry!.value);
        }
      },
    };
  }
}

function dataUrlToBlobUrl(dataUrl: string): string | null {
  const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
  if (!match || typeof URL.createObjectURL !== "function") return null;
  const decoded = atob(match[2]);
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i += 1) {
    bytes[i] = decoded.charCodeAt(i);
  }
  return URL.createObjectURL(new Blob([bytes], { type: match[1] }));
}

async function loadDiskImageSource(
  cwd: string,
  diskPath: string,
  attachmentId?: string,
): Promise<string | null> {
  if (!cwd || !isAgentAttachmentDiskPath(diskPath)) return null;
  const result = await readAgentAttachmentFile({
    cwd,
    diskPath,
    attachmentId,
  });
  if (result?.kind !== "image" || !result.dataUrl) return null;
  return dataUrlToBlobUrl(result.dataUrl);
}

const attachmentImageSources = new AttachmentImageSourceCache(
  loadDiskImageSource,
  (source) => URL.revokeObjectURL(source),
);

export function useAttachmentImageSource(args: {
  cwd?: string | null;
  diskPath?: string;
  attachmentId?: string;
  legacyUri?: string;
  /** Hidden retained chat surfaces stay mounted. Disable their reads so the
   *  twelve-view deck does not pin full-resolution blobs for invisible chats. */
  enabled?: boolean;
}): string | null {
  const { cwd, diskPath, attachmentId, legacyUri, enabled = true } = args;
  const readKey = enabled && cwd && diskPath && !legacyUri
    ? JSON.stringify([cwd, diskPath, attachmentId]) : null;
  const [image, setImage] = useState<{ key: string; source: string } | null>(null);

  useEffect(() => {
    if (!readKey || !cwd || !diskPath) return;
    const target = parseCloudWorkspaceKey(cwd);
    const readyGeneration = () => {
      const doc = target && cloudWorkspaceDocument(target);
      return doc && canReadCloudWorkspace(doc) && (doc.status === "ready" || doc.status === "busy")
        ? `ready:${doc.generation.number}` : "";
    };
    let live = true;
    let lease: AttachmentImageLease | undefined;
    let lastRead = "";
    let readiness = readyGeneration();
    let wake = 0;
    let failed = false;
    const read = () => {
      const key = readiness ? `${readiness}:${wake}` : "";
      lastRead = key;
      failed = false;
      lease?.release();
      lease = attachmentImageSources.acquire(cwd, diskPath, attachmentId, key);
      void lease.source.then(next => {
        if (!live) return;
        if (next) setImage({ key: readKey, source: next });
        else {
          failed = true;
          retry();
        }
      });
    };
    const retry = () => {
      if (failed && readiness && lastRead !== `${readiness}:${wake}`) read();
    };
    const unsubscribe = target ? subscribeCloudWorkspaces(() => {
      const next = readyGeneration();
      if (next && next !== readiness) wake++;
      readiness = next;
      retry();
    }) : undefined;
    setImage(null);
    read();
    return () => {
      live = false;
      unsubscribe?.();
      lease?.release();
    };
  }, [cwd, diskPath, attachmentId, readKey]);

  return enabled ? legacyUri ?? (image?.key === readKey ? image.source : null) : null;
}
