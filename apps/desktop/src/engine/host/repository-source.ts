import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { localWindowsPath } from "./windows-profile";
import { within } from "./profile";

/**
 * A Git remote as this host compares it: parsed, never as text, so an allowed
 * `https://git.example/org` can't admit `org-evil` or `org/../other`.
 */
export type RepositorySource =
  | { kind: "web"; scheme: "https" | "http"; host: string; segments: string[]; url: string }
  | { kind: "ssh"; scheme: "ssh"; host: string; relative: boolean; segments: string[]; url: string }
  | { kind: "file"; path: string; url: string };

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
// A scp path is relative to the login's home. ssh:// paths start at the server root.
function sshSource(text: string): RepositorySource | null {
  if (!/^[\x21-\x7e]+$/.test(text)) return null;
  const absolute = /^ssh:\/\/([^@/]+)@([^:/]+)(?::([0-9]+))?\/(.*)$/i.exec(text);
  const scp = /^([^@/]+)@([^:/]+):([^/].*)$/.exec(text);
  const user = absolute?.[1] ?? scp?.[1], host = absolute?.[2] ?? scp?.[2];
  const port = Number(absolute?.[3] ?? 22);
  const path = (absolute?.[4] ?? scp?.[3])?.replace(/\/$/, "");
  if (!user || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(user) || !host || host.length > 253 ||
      !host.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part)) ||
      !(port >= 1 && port <= 65535) || !path) return null;
  const segments = path.split("/");
  if (!segments.every(part => /^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/.test(part) && part !== "." && part !== "..")) return null;
  const address = user + "@" + host.toLowerCase();
  return { kind: "ssh", scheme: "ssh", host: address + ":" + port, relative: !!scp, segments,
    url: scp ? address + ":" + path : "ssh://" + address + ":" + port + "/" + path };
}

/** Decoded path segments, or null when any could mean something other than one plain name. */
function segmentsOf(pathname: string): string[] | null {
  const parts = pathname.replace(/^\//, "").replace(/\/$/, "").split("/");
  if (parts.length === 1 && parts[0] === "") return [];
  const segments: string[] = [];
  for (const part of parts) {
    let decoded: string;
    try { decoded = decodeURIComponent(part); } catch { return null; }
    if (!decoded || decoded === "." || decoded === ".." || /[/\\\p{Cc}]/u.test(decoded)) return null;
    segments.push(decoded);
  }
  return segments;
}

function parse(text: string, platform: NodeJS.Platform): RepositorySource | null {
  if (!/^(?:https?|file):/i.test(text)) return sshSource(text);
  // Read before URL parsing, which would resolve `..` and turn `\` into `/`.
  const raw = /^(https?|file):\/\/([^/?#\\]*)(\/[^?#|\\]*)?$/i.exec(text);
  if (!raw || !/^[\x21-\x7e]+$/.test(text)) return null;
  const segments = segmentsOf(raw[3] ?? "/");
  if (!segments) return null;
  let url: URL;
  try { url = new URL(text); } catch { return null; }
  if (url.protocol === "file:") {
    if (raw[2] || !segments.length) return null;
    let file: string;
    try { file = fileURLToPath(url, { windows: platform === "win32" }); } catch { return null; }
    if (platform === "win32" && !localWindowsPath(file.replace(/\\$/, ""))) return null;
    return { kind: "file", path: file.replace(/[/\\]$/, ""), url: url.href.replace(/\/$/, "") };
  }
  if (!raw[2] || raw[2].includes("@") || !url.hostname || url.hostname.endsWith(".")) return null;
  if (url.protocol === "http:" && !LOOPBACK.has(url.hostname)) return null;
  return {
    kind: "web", scheme: url.protocol === "https:" ? "https" : "http", host: url.host,
    // GitHub serves one repository under every spelling of its name.
    segments: url.host === "github.com" ? segments.map(part => part.toLowerCase()) : segments,
    url: url.href.replace(/\/$/, ""),
  };
}

/** Null for anything this host never clones from: another transport, a credential, or a path that isn't plain. */
export function parseRepositorySource(text: string, platform: NodeJS.Platform = process.platform): RepositorySource | null {
  const source = parse(text, platform);
  return source?.kind === "web" && !source.segments.length ? null : source;
}

/**
 * What an approved checkout's own `origin` names, to compare and never to
 * clone from. SSH as forges write it, for the `git` account on SSH's own
 * port, is the HTTPS address of the same host and path. Any other account,
 * port or home folder can name a different repository, so it matches nothing.
 */
export function originSource(origin: string): RepositorySource | null {
  if (path.isAbsolute(origin)) origin = pathToFileURL(origin).href;
  const ssh = /^(?:ssh|git\+ssh|ssh\+git):\/\/git@([A-Za-z0-9.-]+)(?::22)?\/([^?#\\]+)$/i.exec(origin) ?? /^git@([A-Za-z0-9.-]+):\/?([^/%?#\\][^%?#\\]*)$/.exec(origin);
  const text = ssh && !ssh[2]!.startsWith("~") ? `https://${ssh[1]}/${ssh[2]}` : origin.replace(/^(https?:\/\/)[^/@]*@/i, "$1");
  const source = parseRepositorySource(text);
  return source?.kind === "ssh" ? null : source;
}

/** An owner's entry: one repository, or a folder, organization or server whose repositories are all allowed. */
export function parseAllowedSource(text: string, platform: NodeJS.Platform = process.platform): RepositorySource | null {
  return parse(text, platform);
}

const withoutGit = (name: string) => name.length > 4 && name.endsWith(".git") ? name.slice(0, -4) : name;
const plainLast = (segments: readonly string[]) => segments.map((part, index) => index === segments.length - 1 ? withoutGit(part) : part);

/** The folder Git would open for a file source, with links resolved, or null when there is none. */
function realFolder(file: string): string | null {
  for (const candidate of [file, file + ".git"]) {
    try { return process.platform === "win32" ? realpathSync.native(candidate) : realpathSync(candidate); } catch { /* not there */ }
  }
  return null;
}

/**
 * Whether a folder holds its own repository. A linked worktree or a submodule
 * names another folder's, in a `.git` file or its Git folder's `commondir`,
 * and Git would serve that one instead.
 */
function ownsRepository(folder: string): boolean {
  const dotGit = lstatSync(path.join(folder, ".git"), { throwIfNoEntry: false });
  if (dotGit && !dotGit.isDirectory()) return false;
  return !lstatSync(path.join(folder, ...(dotGit ? [".git"] : []), "commondir"), { throwIfNoEntry: false });
}

/** Whether a repository may be cloned from this address now. */
export function allowsSource(entries: readonly RepositorySource[], source: RepositorySource): boolean {
  if (source.kind === "file") {
    const folder = realFolder(source.path);
    if (folder === null || !ownsRepository(folder)) return false;
  }
  return coversSource(entries, source);
}

/** Whether an address is among those allowed, whatever is there now: a disk can be away. */
export function coversSource(entries: readonly RepositorySource[], source: RepositorySource): boolean {
  if (source.kind === "file") {
    const folder = realFolder(source.path) ?? source.path;
    return entries.some(entry => entry.kind === "file" && within(folder, realFolder(entry.path) ?? entry.path));
  }
  const wanted = source.kind === "ssh" ? source.segments : plainLast(source.segments);
  return entries.some(entry => {
    if (entry.kind === "file" || entry.scheme !== source.scheme || entry.host !== source.host) return false;
    if (entry.kind === "ssh" && (source.kind !== "ssh" || entry.relative !== source.relative)) return false;
    const allowed = entry.kind === "ssh" ? entry.segments : plainLast(entry.segments);
    return allowed.length <= wanted.length && allowed.every((part, index) => part === wanted[index]);
  });
}

export function sameSource(a: RepositorySource, b: RepositorySource): boolean {
  return sourceKey(a) === sourceKey(b);
}

/** One spelling for every address of the same repository. */
export function sourceKey(source: RepositorySource): string {
  if (source.kind === "ssh") return JSON.stringify([source.scheme, source.host, source.relative, ...source.segments]);
  if (source.kind === "web") return JSON.stringify([source.scheme, source.host, ...plainLast(source.segments)]);
  const folder = realFolder(source.path) ?? source.path;
  return JSON.stringify(["file", /^[a-z]:\\/i.test(folder) ? folder.toLowerCase() : folder]);
}

/** The repository's own name, made safe for a folder and a repository id on every platform. */
export function sourceName(source: RepositorySource): string {
  const last = source.kind !== "file" ? source.segments.at(-1)! : source.path.split(/[/\\]/).at(-1)!;
  const name = withoutGit(last).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 64).replace(/[^A-Za-z0-9]+$/, "");
  return name || "repository";
}
