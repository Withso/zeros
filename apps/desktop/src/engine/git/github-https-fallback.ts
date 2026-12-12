// GitHub over HTTPS when a network blocks SSH (Local engine Git only).
//
// The choice is applied per command with fixed engine-owned `url.insteadOf`
// rewrites; the repository's own config and remote URLs are never changed,
// and callers still cannot pass arbitrary `-c` settings to runGit. The person
// is asked first; an accepted choice is kept per repository (its Git common
// directory) in Zeros' data directory, and a declined one for this session.

import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { zerosDataDir } from "../db/paths";
import { hasZerosGitCredential } from "./credential-broker";
import { GitError } from "./errors";

const GITHUB_HTTPS_BASE = "https://github.com/";
/** Prefixes the rewrite replaces. They match what `githubSshHttpsUrl` accepts. */
const GITHUB_SSH_PREFIXES = [
  "git@github.com:",
  "ssh://git@github.com/",
  "ssh://git@github.com:22/",
] as const;
/** Bounded so a blocked network fails in time for the prompt; the OS default
 * TCP connect timeout outlasts the engine's 60 s network-command budget. */
export const GITHUB_SSH_CONNECT_TIMEOUT_SECONDS = 20;

const OFFER_LIFETIME_MS = 10 * 60_000;
const MAX_OFFERS = 64;
const MAX_REPOSITORIES = 512;
const MAX_URLS_PER_REPOSITORY = 16;

let httpsBase = GITHUB_HTTPS_BASE;
let storePathOverride: string | null = null;
let memoryStore: StoreFile | null = null;
const declinedRepositories = new Set<string>();
const offers = new Map<
  string,
  { repository: string; sshUrl: string; expiresAt: number }
>();

type GitRunner = (
  args: string[],
  cwd: string,
) => Promise<{ stdout: string }>;

interface StoreFile {
  version: 1;
  repositories: Record<string, { urls: string[] }>;
}

export function setGithubHttpsBaseForTesting(base: string | null): void {
  httpsBase = base ?? GITHUB_HTTPS_BASE;
}

export function setGithubHttpsStorePathForTesting(file: string | null): void {
  storePathOverride = file;
  memoryStore = null;
  declinedRepositories.clear();
  offers.clear();
}

/** The HTTPS form of a github.com SSH remote, or null for anything else. */
export function githubSshHttpsUrl(url: string): string | null {
  const prefix = GITHUB_SSH_PREFIXES.find((candidate) =>
    url.startsWith(candidate),
  );
  if (!prefix) return null;
  const repository = url.slice(prefix.length);
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/?$/.test(repository)) return null;
  return `${GITHUB_HTTPS_BASE}${repository}`;
}

/** Engine-owned `-c` pairs that send this command's github.com SSH URLs over
 * HTTPS. Never caller-supplied. */
export function githubHttpsRewriteArgs(): string[] {
  return GITHUB_SSH_PREFIXES.flatMap((prefix) => [
    "-c",
    `url.${httpsBase}.insteadOf=${prefix}`,
  ]);
}

export function githubHttpsHost(): { protocol: "http" | "https"; host: string; authority: string } {
  const parsed = new URL(httpsBase);
  return {
    protocol: parsed.protocol === "http:" ? "http" : "https",
    host: parsed.hostname.toLowerCase(),
    authority: parsed.host.toLowerCase(),
  };
}

/** An SSH connection that never reached GitHub: timed out, refused, or cut
 * at the key exchange on port 22. Authentication, host-key and DNS failures
 * are not network blocks, and HTTPS would not help a machine that is offline. */
export function isSshConnectBlocked(stderr: string): boolean {
  if (
    /permission denied \(|host key verification failed|remote host identification has changed|could not resolve hostname|network is unreachable/i.test(
      stderr,
    )
  ) {
    return false;
  }
  return (
    /ssh: connect to host \S+ port 22: (?:connection timed out|operation timed out|connection refused)/i.test(
      stderr,
    ) ||
    /connection (?:timed out during banner exchange|(?:reset|closed) by \S+ port 22)/i.test(
      stderr,
    ) ||
    /kex_exchange_identification: (?:read: connection reset by peer|connection closed by remote host)/i.test(
      stderr,
    )
  );
}

function storePath(): string | null {
  if (storePathOverride) return storePathOverride;
  if (process.env.NODE_ENV === "test" && !process.env.ZEROS_DATA_DIR) return null;
  return path.join(zerosDataDir(), "github-https-repositories.json");
}

function emptyStore(): StoreFile {
  return { version: 1, repositories: {} };
}

function readStore(): StoreFile {
  const file = storePath();
  if (!file) return memoryStore ?? emptyStore();
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<StoreFile>;
    if (parsed?.version !== 1 || typeof parsed.repositories !== "object" || !parsed.repositories) {
      return emptyStore();
    }
    const repositories: StoreFile["repositories"] = {};
    for (const [key, value] of Object.entries(parsed.repositories)) {
      const urls = Array.isArray(value?.urls)
        ? value.urls.filter((url): url is string => typeof url === "string" && githubSshHttpsUrl(url) !== null)
        : [];
      if (path.isAbsolute(key) && urls.length) repositories[key] = { urls };
    }
    return { version: 1, repositories };
  } catch {
    return emptyStore();
  }
}

function writeStore(store: StoreFile): void {
  const file = storePath();
  if (!file) {
    memoryStore = store;
    return;
  }
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, file);
  } catch {
    // Losing the choice only means the person is asked again.
  }
}

function updateRepository(
  repository: string,
  update: (urls: string[]) => string[],
): void {
  const store = readStore();
  const urls = update(store.repositories[repository]?.urls ?? []);
  if (urls.length) store.repositories[repository] = { urls: urls.slice(-MAX_URLS_PER_REPOSITORY) };
  else delete store.repositories[repository];
  const keys = Object.keys(store.repositories);
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_REPOSITORIES))) {
    delete store.repositories[key];
  }
  writeStore(store);
}

/** One choice per repository: worktrees share their primary's Git directory. */
export async function githubHttpsRepositoryKey(
  cwd: string,
  git: GitRunner,
): Promise<string | null> {
  try {
    const { stdout } = await git(["rev-parse", "--git-common-dir"], cwd);
    const directory = stdout.trim();
    if (!directory) return null;
    return realpathSync(path.resolve(cwd, directory));
  } catch {
    return null;
  }
}

/** Remote URLs as Git uses them (with the person's own insteadOf applied). */
async function configuredRemoteUrls(cwd: string, git: GitRunner): Promise<Set<string> | null> {
  try {
    const { stdout } = await git(["remote", "-v"], cwd);
    const urls = new Set<string>();
    for (const line of stdout.split("\n")) {
      const match = /^[^\t]+\t(.+) \((?:fetch|push)\)$/.exec(line);
      if (match) urls.add(match[1]!);
    }
    return urls;
  } catch {
    return null;
  }
}

/** Whether this repository chose HTTPS for this SSH URL. A choice whose URL is
 * no longer one of the repository's remotes is forgotten. */
export async function githubHttpsRemembered(
  cwd: string,
  sshUrl: string,
  git: GitRunner,
): Promise<boolean> {
  if (!Object.keys(readStore().repositories).length) return false;
  const repository = await githubHttpsRepositoryKey(cwd, git);
  if (!repository) return false;
  const urls = readStore().repositories[repository]?.urls;
  if (!urls?.length) return false;
  const configured = await configuredRemoteUrls(cwd, git);
  if (!configured) return false;
  const current = urls.filter((url) => configured.has(url));
  if (current.length !== urls.length) updateRepository(repository, () => current);
  return current.includes(sshUrl);
}

export async function forgetGithubHttps(
  cwd: string,
  sshUrl: string,
  git: GitRunner,
): Promise<void> {
  const repository = await githubHttpsRepositoryKey(cwd, git);
  if (repository) updateRepository(repository, (urls) => urls.filter((url) => url !== sshUrl));
}

/** The URL Git would use for `remote` with the HTTPS rewrite, or null when
 * the person's own config would still route it elsewhere. */
export async function githubHttpsEffectiveUrl(
  cwd: string,
  remote: string,
  git: GitRunner,
): Promise<string | null> {
  if (!remote || remote.startsWith("-")) return null;
  try {
    const { stdout } = await git(
      [...githubHttpsRewriteArgs(), "ls-remote", "--get-url", remote],
      cwd,
    );
    const url = stdout.trim();
    if (!url.startsWith(httpsBase) || /[\s@?#]/.test(url.slice(httpsBase.length))) return null;
    return url;
  } catch {
    return null;
  }
}

function pruneOffers(now: number): void {
  for (const [id, offer] of offers) {
    if (offer.expiresAt <= now) offers.delete(id);
  }
  while (offers.size > MAX_OFFERS) offers.delete(offers.keys().next().value!);
}

/** An offer id when this blocked SSH command could run over HTTPS with the
 * person's Zeros GitHub sign-in, otherwise null. */
export async function githubHttpsOffer(
  cwd: string,
  target: { remote: string; sshUrl: string },
  git: GitRunner,
): Promise<string | null> {
  const repository = await githubHttpsRepositoryKey(cwd, git);
  if (!repository || declinedRepositories.has(repository)) return null;
  const host = githubHttpsHost();
  const repositoryPath = githubSshHttpsUrl(target.sshUrl)?.slice(GITHUB_HTTPS_BASE.length);
  if (!repositoryPath) return null;
  if (!(await hasZerosGitCredential({ contextId: `cwd:${cwd}`, ...host, path: repositoryPath }))) return null;
  if (!(await githubHttpsEffectiveUrl(cwd, target.remote, git))) return null;
  const now = Date.now();
  pruneOffers(now);
  const id = randomUUID();
  offers.set(id, { repository, sshUrl: target.sshUrl, expiresAt: now + OFFER_LIFETIME_MS });
  return id;
}

/** Use HTTPS from now on, or stop asking for this repository this session. */
export function answerGithubHttpsOffer(id: string, choice: "https" | "not-now"): void {
  pruneOffers(Date.now());
  const offer = offers.get(id);
  if (!offer) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: "This HTTPS offer has expired. Try the Git operation again.",
    });
  }
  offers.delete(id);
  if (choice === "https") {
    declinedRepositories.delete(offer.repository);
    updateRepository(offer.repository, (urls) => [
      ...urls.filter((url) => url !== offer.sshUrl),
      offer.sshUrl,
    ]);
  } else {
    declinedRepositories.add(offer.repository);
  }
}
