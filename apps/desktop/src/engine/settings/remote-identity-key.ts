// A repository's identity from a Git remote URL, the half of repo-identity.ts
// both processes need. Settings follow a folder by it (D54) and the renderer
// matches a checkout on this Mac to its GitHub repository with it (Customize
// D84). It imports nothing, so the renderer bundle can import it.

/** `host/owner/repo`, lowercased, without credentials, port, scheme or `.git`; null for local-path remotes. */
export function remoteIdentityKey(url: string): string | null {
  const input = url.trim();
  if (!input) return null;
  let host: string;
  let rawPath: string;
  const scp = input.includes("://") ? null : input.match(/^(?:[^@/:\s]+@)?([^:/\s]+):(.+)$/);
  if (scp) {
    host = scp[1]!;
    rawPath = scp[2]!;
  } else {
    let parsed: URL;
    try {
      parsed = new URL(input);
    } catch {
      return null;
    }
    if (!["http:", "https:", "ssh:", "git:", "git+ssh:", "ssh+git:"].includes(parsed.protocol)) return null;
    host = parsed.hostname;
    rawPath = decodeURIComponentSafe(parsed.pathname);
  }
  const repoPath = trimTrailingSlashes(trimTrailingSlashes(trimLeadingSlashes(rawPath)).replace(/\.git$/i, ""));
  if (!host || !repoPath || repoPath.split("/").some((part) => part === "" || part === "." || part === "..")) return null;
  return `${host.toLowerCase()}/${repoPath.toLowerCase()}`;
}

/** Index scans, not `/\/+$/`: that regular expression backtracks over every run of slashes inside a hostile path. */
function trimLeadingSlashes(value: string): string {
  let start = 0;
  while (start < value.length && value.charCodeAt(start) === 0x2f) start++;
  return value.slice(start);
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x2f) end--;
  return value.slice(0, end);
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
