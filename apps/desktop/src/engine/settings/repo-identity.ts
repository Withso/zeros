import { closeSync, fstatSync } from "node:fs";
import path from "node:path";
import { openBoundedFileSync, readBoundedUtf8DescriptorSync, readBoundedUtf8FileSync } from "../files/bounded-read-sync";
import { remoteIdentityKey } from "./remote-identity-key";

/**
 * A repository's identity from its Git remote, stored beside a folder's settings so a moved or renamed folder is
 * recognised (settings stay keyed by folder). Read from the Git config file (no subprocess: settings resolve on every
 * Git operation and agent spawn). Anyone can write that file, so an identity alone never grants a folder settings.
 */

/** Parsed in the import-free module the renderer shares. */
export { remoteIdentityKey };

function unquote(value: string): string {
  const trimmed = value.replace(/\s[;#].*$/, "").trim();
  return trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2 ? trimmed.slice(1, -1) : trimmed;
}

/** Remote URLs by name from a Git config file's text. */
export function remoteUrlsFromGitConfig(text: string): Map<string, string> {
  const urls = new Map<string, string>();
  let remote: string | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const section = line.match(/^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/);
    if (section) {
      remote = section[1]!.toLowerCase() === "remote" && section[2] !== undefined ? section[2] : null;
      continue;
    }
    if (remote === null) continue;
    const entry = line.match(/^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*)$/);
    // The first url is the fetch URL Git uses; later ones are extra push targets.
    if (entry && entry[1]!.toLowerCase() === "url" && !urls.has(remote)) urls.set(remote, unquote(entry[2]!));
  }
  return urls;
}

/**
 * The config file shared by every worktree of the checkout at `root`, or null when there is no Git metadata. Each
 * file is opened once without following links and read through that descriptor.
 */
function gitConfigFile(root: string): string | null {
  const dotGit = path.join(root, ".git");
  let gitDir = dotGit;
  try {
    const fd = openBoundedFileSync(dotGit);
    let pointer: string | null = null;
    try {
      if (!fstatSync(fd).isDirectory()) pointer = readBoundedUtf8DescriptorSync(fd, 64 * 1024).trim();
    } finally {
      closeSync(fd);
    }
    if (pointer !== null) {
      if (!pointer.startsWith("gitdir: ")) return null;
      gitDir = path.resolve(root, pointer.slice(8));
      try {
        gitDir = path.resolve(gitDir, readBoundedUtf8FileSync(path.join(gitDir, "commondir"), 64 * 1024, { noFollow: true }).trim());
      } catch {
        /* a submodule's own Git directory has no commondir */
      }
    }
  } catch {
    return null;
  }
  return path.join(gitDir, "config");
}

const cache = new Map<string, { signature: string; identity: string | null }>();
const CACHE_LIMIT = 256;

/** `origin`, else the only remote; null without one (such a folder is never recognised after a move). */
export function repositoryIdentityForRoot(root: string): string | null {
  const file = gitConfigFile(root);
  if (!file) return null;
  let fd: number;
  try {
    fd = openBoundedFileSync(file);
  } catch {
    return null;
  }
  try {
    // The signature and the text come from the same descriptor, so they always describe the same file.
    let signature: string;
    try {
      const info = fstatSync(fd);
      signature = `${file}:${info.dev}:${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
    } catch {
      return null;
    }
    const cached = cache.get(root);
    if (cached?.signature === signature) return cached.identity;
    let identity: string | null = null;
    try {
      const urls = remoteUrlsFromGitConfig(readBoundedUtf8DescriptorSync(fd, 1024 * 1024));
      const url = urls.get("origin") ?? (urls.size === 1 ? [...urls.values()][0] : undefined);
      identity = url ? remoteIdentityKey(url) : null;
    } catch {
      identity = null;
    }
    if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!);
    cache.set(root, { signature, identity });
    return identity;
  } finally {
    closeSync(fd);
  }
}
