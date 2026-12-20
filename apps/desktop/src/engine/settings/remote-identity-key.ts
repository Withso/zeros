// A repository's identity from a Git remote URL, the half of repo-identity.ts
// both processes need. Settings follow a folder by it (D54); the renderer
// (Customize D84) and the engine's organization MCP servers map a checkout
// to its GitHub repository with it. It imports nothing, so the renderer
// bundle can import it.

interface RemoteParts {
  host: string;
  /** Without leading or trailing slashes or `.git`, in the remote's case. */
  repoPath: string;
  /** scp-like or an SSH URL: the forms an OpenSSH Host alias can appear in. */
  ssh: boolean;
}

function remoteParts(url: string): RemoteParts | null {
  const input = url.trim();
  if (!input) return null;
  let host: string;
  let rawPath: string;
  let ssh: boolean;
  const scp = input.includes("://") ? null : input.match(/^(?:[^@/:\s]+@)?([^:/\s]+):(.+)$/);
  if (scp) {
    host = scp[1]!;
    rawPath = scp[2]!;
    ssh = true;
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
    ssh = ["ssh:", "git+ssh:", "ssh+git:"].includes(parsed.protocol);
  }
  const repoPath = trimTrailingSlashes(trimTrailingSlashes(trimLeadingSlashes(rawPath)).replace(/\.git$/i, ""));
  if (!host || !repoPath || repoPath.split("/").some((part) => part === "" || part === "." || part === "..")) return null;
  return { host, repoPath, ssh };
}

/** `host/owner/repo`, lowercased, without credentials, port, scheme or `.git`; null for local-path remotes. Stored
 * beside a folder's settings (D54), so its output is kept as it is: a GitHub alias host keeps its own key here. */
export function remoteIdentityKey(url: string): string | null {
  const parts = remoteParts(url);
  return parts ? `${parts.host.toLowerCase()}/${parts.repoPath.toLowerCase()}` : null;
}

const GITHUB_HOSTS = new Set(["github.com", "www.github.com", "ssh.github.com"]);
/** An OpenSSH Host alias by the `github.com-<account>` convention (D93), recognised by its name alone: the SSH
 * config is not read, so the renderer and the engine reach the same answer. */
const GITHUB_SSH_ALIAS = /^github\.com-[a-z0-9._-]+$/;

/** The GitHub repository a remote names, in the remote's case: github.com over HTTPS, SSH or scp-like syntax, or a
 * `github.com-<account>` SSH alias. Null for another host, a local path or anything but `owner/repo`. */
export function githubRemoteRepository(url: string): { owner: string; repo: string } | null {
  const parts = remoteParts(url);
  if (!parts) return null;
  const host = parts.host.toLowerCase().replace(/\.$/, "");
  if (!GITHUB_HOSTS.has(host) && !(parts.ssh && GITHUB_SSH_ALIAS.test(host))) return null;
  const segments = parts.repoPath.split("/");
  if (segments.length !== 2) return null;
  return { owner: segments[0]!, repo: segments[1]! };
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
