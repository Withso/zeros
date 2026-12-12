// Any web page or script can fire a Create link, so it only pre-fills Create;
// the person still presses Create. Desktop main and renderer share this parser.

import { LOCAL_LINK_SCHEMES, type LocalLinkScheme } from "./local-orchestration";

export const CREATE_LINK_ACTION = "create" as const;

export interface CreateLink {
  scheme: LocalLinkScheme;
  kind: typeof CREATE_LINK_ACTION;
  /** A GitHub repository as `owner/name`, in the link's case. */
  repository: string;
  branch: string | null;
}

const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;
// Git ref-name rules a branch from a link must meet; no full refs.
const BRANCH = /^(?![-/.])(?!refs\/)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!.*\/\.)(?!.*\.lock(?:\/|$))(?!.*[/.]$)[^\s~^:?*[\\\x00-\x1f\x7f]+$/;
const PARAMS = new Set(["repo", "branch"]);

export function isCreateLinkRepository(value: string): boolean {
  return REPOSITORY.test(value);
}

export function isCreateLinkBranch(value: string): boolean {
  return value.length <= 255 && value !== "@" && BRANCH.test(value);
}

/** `<scheme>://create?repo=<owner>/<name>[&branch=<name>]`. */
export function formatCreateLink(
  scheme: LocalLinkScheme,
  target: { repository: string; branch?: string | null },
): string {
  if (!LOCAL_LINK_SCHEMES.includes(scheme)) throw new Error("Unknown Zeros link scheme.");
  if (!isCreateLinkRepository(target.repository)) throw new Error("Invalid repository for a Create link.");
  if (target.branch != null && !isCreateLinkBranch(target.branch)) throw new Error("Invalid branch for a Create link.");
  const query = new URLSearchParams({ repo: target.repository });
  if (target.branch != null) query.set("branch", target.branch);
  return `${scheme}://${CREATE_LINK_ACTION}?${query.toString()}`;
}

/** Parse exactly one link. Userinfo, a port, a path, a fragment, an unknown or
 * repeated parameter, or an unknown scheme make it not a Create link. */
export function parseCreateLink(text: string): CreateLink | null {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return null;
  }
  const scheme = url.protocol.slice(0, -1) as LocalLinkScheme;
  if (!LOCAL_LINK_SCHEMES.includes(scheme)) return null;
  if (url.hostname !== CREATE_LINK_ACTION || url.username || url.password || url.port) return null;
  if (url.pathname !== "" || url.hash) return null;
  const keys = [...url.searchParams.keys()];
  if (keys.some(key => !PARAMS.has(key)) || new Set(keys).size !== keys.length) return null;
  const repository = url.searchParams.get("repo");
  const branch = url.searchParams.get("branch");
  if (!repository || !isCreateLinkRepository(repository)) return null;
  if (branch !== null && !isCreateLinkBranch(branch)) return null;
  return { scheme, kind: CREATE_LINK_ACTION, repository, branch };
}
