import { mergePreview } from "./merge-preview";
import { createHash } from "node:crypto";
import { access, lstat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { boundedInteger, commandRunner, GitCommandError, safeRef, type CommandOptions, type CommandRunner } from "./commands";
import { bucketPorcelain, parseNameStatus, parseNumstat, parseUnifiedDiff, type DiffFileSummary } from "./git-parsers";
import { reqString, unsupported, WorkspaceError, type WorkspaceScope } from "./scope";
import { CheckedFiles, descriptorPath } from "./checked-files";
import { githubRemoteRepository } from "./github-remote";
import { githubSshAliasUrl } from "@zeros/protocol/github-ssh-alias";
import { changesHistorySchema } from "@zeros/protocol/changes-history";
import { hasIndependentHeadRoots, configuredPullStrategy, validateGitReset, requireGitPaths, gitResetArgs, gitRestoreArgs, parseGitRemotes, parseGitCatalogRefs, parseGitBranchRefs, parseGitWorktrees, EMPTY_GIT_BLAME, GIT_BLAME_ARGS, parseGitBlame } from "@zeros/protocol/git-review-actions";

type ConflictState = "merge" | "rebase" | "cherry-pick" | "revert" | null;
interface GitOptions {
  published?: (branch: string, repository: string) => Promise<void>;
  run?: CommandRunner;
  baseBranch?: () => string;
  archiveOnMerge?: () => boolean;
  githubRepository?: () => string;
  devFixtureUrl?: () => string | undefined;
  setBaseBranch?: (branch: string) => Promise<void>;
  changed?: () => void;
  historyDiff?: (params: Record<string, unknown>) => Promise<unknown>;
  resolveSshAlias?: (url: string) => Promise<string | null>;
}
const WRITE_OPS = new Set(["git.prepareGithub", "git.stage", "git.unstage", "git.discard", "git.clean", "git.commit", "git.push", "git.pull", "git.rebase", "git.fetch", "git.stashSave", "git.stashPop", "git.stashApply", "git.stashDrop", "git.checkoutBranch", "git.createBranch", "git.renameBranch", "git.changeTarget", "git.merge", "git.cherryPick", "git.revert", "git.continue", "git.abort", "git.deleteBranch", "git.tagCreate", "git.tagDelete"]);
export const isGitMutation = (op: string, params: Record<string, unknown> = {}): boolean => WRITE_OPS.has(op) || op === "git.reset" || op === "git.restore" || op === "git.repoBranchCatalog" && params.fetch === true;
export const DEFERRED_GIT_OPS = ["git.stageHunk", "git.unstageHunk", "git.discardHunk", "git.initInPlace"] as const;
const invalid = (message: string) => new WorkspaceError("VALIDATION_FAILED", message);
/** Changes' Hide whitespace: the patch only, never the file list or line totals. */
const whitespace = (params: Record<string, unknown>) => (params.ignoreWhitespace === true ? ["--ignore-all-space"] : []);

/** One checkout-scoped writer queue. Ordinary reads never wait behind a
 * fetch, push or editor operation; every comparison has its own Git baseline. */
const AGENT_DIFF_MAX_BYTES = 256 * 1024;
const AGENT_DIFF_GIT_BYTES = 6 * 1024 * 1024;

export class GitService {
  private readonly run: CommandRunner;
  private previewing = false;
  private mutations = Promise.resolve();
  constructor(readonly scope: WorkspaceScope, private readonly options: GitOptions = {}) { this.run = options.run ?? commandRunner(scope.root); }
  get baseBranch(): string { return this.options.baseBranch?.() ?? this.scope.workspace.baseBranch; }

  /** Without git-lfs configured, Git stores LFS-tracked files whole instead
   * of as pointers. Refuse that commit rather than bloat history; a VM whose
   * recipe installs git-lfs commits them normally. Deletions carry no content. */
  private async assertLfsCommitSupported(files: string[]): Promise<void> {
    if (await this.probe(["config", "--get", "filter.lfs.clean"]) || await this.probe(["config", "--get", "filter.lfs.process"])) return;
    const staged = (await this.git(["diff", "--cached", "--name-only", "--diff-filter=d", "-z", ...(files.length ? ["--", ...this.literal(files)] : [])], { readOnly: true }))
      .split("\0").filter(Boolean);
    if (!staged.length) return;
    const fields = (await this.git(["check-attr", "-z", "filter", "--", ...staged], { readOnly: true })).split("\0");
    const lfs: string[] = [];
    for (let index = 0; index + 2 < fields.length; index += 3) if (fields[index + 2] === "lfs") lfs.push(fields[index]!);
    if (lfs.length)
      throw new WorkspaceError("VALIDATION_FAILED", `This commit includes Git LFS files (${lfs.slice(0, 3).join(", ")}${lfs.length > 3 ? ` and ${lfs.length - 3} more` : ""}), but git-lfs isn't set up on this Cloud Computer, so they would be stored whole. Add git-lfs to the Cloud Computer recipe, or commit them from a Local workspace.`);
  }

  handle(op: string, params: Record<string, unknown>): Promise<unknown> {
    this.scope.assertId(params.workspaceId);
    for (const key of ["cwd", "folder", "repoRoot"]) if (params[key] !== undefined) this.scope.folder(params[key]);
    if (!isGitMutation(op, params)) return this.read(op, params);
    return this.mutate(() => this.write(op, params));
  }
  mutate<T>(action: () => Promise<T>): Promise<T> {
    const pending = this.mutations.then(async () => {
      try { return await action(); }
      finally { this.options.changed?.(); }
    });
    this.mutations = pending.then(() => {}, () => {});
    return pending;
  }
  flush(): Promise<void> { return this.mutations; }
  // Not --short: a branch that shares its name with a tag would read as heads/<name>.
  async branch(): Promise<string> { return (await this.probe(["symbolic-ref", "--quiet", "HEAD"]))?.replace(/^refs\/heads\//, "") ?? "HEAD"; }
  async head(): Promise<string | null> { return this.probe(["rev-parse", "--verify", "HEAD"]); }
  async upstreamHead(): Promise<string | null> { return this.probe(["rev-parse", "--verify", "--quiet", "@{upstream}"]); }
  private async git(args: string[], options: CommandOptions = {}): Promise<string> { return (await this.run("git", args, options)).stdout; }
  private async probe(args: string[]): Promise<string | null> { try { return (await this.git(args, { readOnly: true })).trim() || null; } catch { return null; } }
  private paths(value: unknown, max = 5000): string[] {
    if (!Array.isArray(value) || value.length > max) throw new WorkspaceError("VALIDATION_FAILED", "Expected a list of workspace file paths.");
    return [...new Set(value.map(path => this.scope.relative(path)))];
  }
  private literal(paths: string[]): string[] { return paths.map(path => `:(literal)${path}`); }

  private async trackedPushUrl(remote: string): Promise<string | null> {
    if (!await this.head() || !await this.probe(["for-each-ref", "--count=1", "--format=%(objectname)", `refs/remotes/${remote}`]))
      return null;
    return this.probe(["remote", "get-url", remote]);
  }

  private async pushFingerprint(remote: string, branch: string, url: string, expected?: string) {
    // Skip URLs carrying HTTP credentials or signed query parameters. A proof
    // is private checkout metadata and cannot observe out-of-band remote resets.
    if (/^https?:\/\/[^/]*@/i.test(url) || /[?#]/.test(url)) return null;
    const oid = await this.probe(["show-ref", "--verify", "--hash", `refs/remotes/${remote}/${branch}`]);
    if (!oid || expected !== undefined && oid !== expected) return null;
    return createHash("sha256").update(url).update("\0").update(oid).digest("hex");
  }

  private async tracksDestination(remote: string, fetchUrl: string | null, url: string | null) {
    if (!fetchUrl || !url || url.includes("\n")) return false;
    if (fetchUrl === url) return true;
    const proof = await this.probe(["config", "--local", "--get", `remote.${remote}.zerosPublished`]);
    const match = /^(\S+) ([a-f0-9]{64})$/.exec(proof ?? "");
    return !!match && match[2] === await this.pushFingerprint(remote, match[1]!, url);
  }

  private async rememberPush(remote: string, branch: string, url: string, published?: string) {
    if (await this.probe(["remote", "get-url", remote]) === url) return;
    if (await this.probe(["remote", "get-url", "--push", "--all", remote]) !== url) return;
    const tip = published ?? await this.probe(["show-ref", "--verify", "--hash", `refs/heads/${branch}`]);
    if (!tip) return;
    const fingerprint = await this.pushFingerprint(remote, branch, url, tip);
    // A failed cache write cannot fail an already published push. Store no remote URL or credentials.
    if (fingerprint) await this.git(["config", "--local", `remote.${remote}.zerosPublished`, `${branch} ${fingerprint}`]).catch(() => {});
  }

  private async githubPushRepository(url: string): Promise<string | null> {
    if (url === this.options.devFixtureUrl?.()) return this.scope.workspace.repository;
    const direct = githubRemoteRepository(url);
    if (direct) return direct;
    const alias = await (this.options.resolveSshAlias?.(url) ??
      githubSshAliasUrl(url, () => this.git(["config", "--get", "--default", "", "core.sshCommand"], { readOnly: true, timeout: 2_000 })));
    return alias ? githubRemoteRepository(alias.replace(/^ssh:\/\/git@(?:www\.|ssh\.)github\.com\//, "ssh://git@github.com/")) : null;
  }

  private async pushDestination(remote: string, { localRefsFirst = false, allowMultiple = false } = {}): Promise<{ url: string; empty: boolean; branch: string | null; repository?: string; multiple?: boolean } | null> {
    try {
      const urls = (await this.probe(["remote", "get-url", "--push", "--all", remote]))?.split("\n") ?? [];
      const url = urls[0];
      if (!url || urls.some(value => !value || value.startsWith("-") || value.includes("\r"))) return null;
      if (urls.length > 1 && !allowMultiple) return null;
      const trackedUrl = localRefsFirst ? await this.trackedPushUrl(remote) : null;
      const timeout = 10_000;
      const hasRefs = async (destination: string) => Boolean((await this.git(["ls-remote", "--", destination, "HEAD", "refs/heads/*"], { readOnly: true, timeout })).trim());
      if (urls.length > 1) {
        const results = await Promise.allSettled(urls.map(destination => trackedUrl === destination || hasRefs(destination)));
        const emptyIndex = results.findIndex(result => result.status === "fulfilled" && !result.value);
        if (emptyIndex >= 0) return { url: urls[emptyIndex]!, empty: true, branch: null, multiple: true };
        return results.every(result => result.status === "fulfilled") ? { url, empty: false, branch: null, multiple: true } : null;
      }
      if (await this.tracksDestination(remote, trackedUrl, url)) return { url, empty: false, branch: null };
      const repository = await this.githubPushRepository(url);
      if (await hasRefs(url)) return { url, empty: false, branch: null, ...(repository ? { repository } : {}) };
      if (!repository) return { url, empty: true, branch: null };
      try {
        const branch = await this.validBranch((await this.run("gh", ["api", "--hostname", "github.com", `repos/${repository}`, "--jq", ".default_branch"], { readOnly: true, timeout })).stdout.trim());
        return { url, empty: true, branch, repository };
      } catch { return { url, empty: true, branch: null, repository }; }
    } catch { return null; }
  }

  private async recordPublication(output: string, branch: string, destination: string) {
    const repository = githubRemoteRepository(destination), ref = `refs/heads/${branch}`;
    if (repository && output.split("\n").some(line => {
      const [flag, refs] = line.split("\t");
      return flag === "*" && refs?.endsWith(`:${ref}`);
    })) await this.options.published?.(branch, repository);
  }

  private async requirePublishedDestination(remote: string) {
    const destination = await this.pushDestination(remote);
    if (!destination) throw invalid("Couldn't verify the push destination. Check the remote and try again.");
    if (destination.empty) throw invalid(`Push the first commit to ${destination.branch ?? "the repository's default branch"} first`);
    return destination.url;
  }

  async tracking(): Promise<{ ahead: number | null; behind: number | null; upstream: string | null }> {
    const upstream = await this.probe(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
    if (!upstream) return { ahead: null, behind: null, upstream: null };
    const counts = await this.probe(["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]);
    if (!counts) return { ahead: null, behind: null, upstream };
    const [ahead, behind] = counts.split(/\s+/).map(Number); return { ahead, behind, upstream };
  }

  async conflictState(): Promise<ConflictState> {
    const dir = await this.probe(["rev-parse", "--absolute-git-dir"]);
    if (!dir) return null;
    for (const [file, state] of [["rebase-merge", "rebase"], ["rebase-apply", "rebase"], ["MERGE_HEAD", "merge"], ["CHERRY_PICK_HEAD", "cherry-pick"], ["REVERT_HEAD", "revert"]] as const) {
      if (await access(join(dir, file)).then(() => true, () => false)) return state;
    }
    return null;
  }

  private async status(params: Record<string, unknown> = {}, { keepContext = false } = {}) {
    const paths = params.paths === undefined ? [] : this.literal(this.paths(params.paths, 256));
    const [raw, conflictState, tracking, shallow, trackedUrl] = await Promise.all([
      this.git(["status", "--porcelain=v1", "-z", "-uall", ...(paths.length ? ["--", ...paths] : [])], { readOnly: true }),
      this.conflictState(), params.includeTracking === false ? { ahead: null, behind: null, upstream: null } : this.tracking(),
      this.probe(["rev-parse", "--is-shallow-repository"]),
      params.checkFirstPushLocally === true ? this.trackedPushUrl("origin") : undefined,
    ]);
    const firstPushProbeNeeded = trackedUrl === undefined ? undefined : !trackedUrl ||
      !await this.tracksDestination("origin", trackedUrl, await this.probe(["remote", "get-url", "--push", "--all", "origin"]));
    const destination = params.includeFirstPush === true
      ? await this.pushDestination("origin", { localRefsFirst: true, allowMultiple: true }) : undefined;
    const repository = this.options.githubRepository?.() ?? this.scope.workspace.repository;
    const firstPush = destination?.branch && destination.repository?.toLowerCase() === repository.toLowerCase()
      ? { branch: destination.branch, committed: Boolean(await this.probe(["ls-tree", "--name-only", "HEAD"])) }
      : null;
    return { ...(this.options.archiveOnMerge?.() ? { archiveOnMerge: true } : {}), ...bucketPorcelain(raw, { keepContext }), conflictState, ...tracking, shallow: shallow === "true",
      ...(firstPushProbeNeeded === undefined ? {} : { firstPushProbeNeeded }),
      ...(destination === undefined ? {} : { firstPush, firstPushRequired: destination?.empty === true, firstPushProbeUnavailable: destination === null }) };
  }

  private async headOrEmpty(): Promise<string> {
    return await this.head() ?? this.emptyTree();
  }

  private async emptyTree(): Promise<string> {
    const format = await this.probe(["rev-parse", "--show-object-format"]);
    return createHash(format === "sha256" ? "sha256" : "sha1").update("tree 0\0").digest("hex");
  }

  private async noOriginTrackingRefs(): Promise<boolean> {
    const refs = await this.git(["for-each-ref", "--count=1", "--format=%(refname)", "refs/remotes/origin"], { readOnly: true });
    return !refs.trim();
  }

  private async resolveBaseRef(base: string): Promise<string | null> {
    const candidates = new Set([base, `origin/${base}`, "origin/HEAD", "main", "master", "origin/main", "origin/master"]);
    for (const ref of candidates) {
      const { code } = await this.run("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { readOnly: true, allowExitCodes: [1] });
      if (code === 0) return ref;
    }
    return null;
  }

  /** Matches Local's deepest local/remote merge-base and creation-reflog
   * fallback, so a stale main or an already-merged branch doesn't lie. */
  private async forkPoint(base = this.baseBranch, explicitBaseOnly = false) {
    safeRef(base);
    const resolved = await this.resolveBaseRef(base);
    const head = await this.head();
    // A fallback trunk can anchor All changes, but cannot replace an explicit history base.
    if (!resolved || !head || (explicitBaseOnly && resolved !== base && resolved !== `origin/${base}`)) return { resolved, head, floor: null };
    let floor: string | null = null;
    for (const ref of new Set([resolved, base, `origin/${base}`])) {
      const candidate = await this.probe(["merge-base", ref, "HEAD"]);
      if (candidate && (!floor || await this.git(["merge-base", "--is-ancestor", floor, candidate], { readOnly: true }).then(() => true, () => false))) floor = candidate;
    }
    if (!floor || floor === head) {
      const branch = await this.branch();
      if (branch !== "HEAD" && branch !== base && branch !== resolved && `origin/${branch}` !== resolved) {
        const oldest = (await this.probe(["reflog", "show", "--format=%H%x09%gs", branch]))?.split("\n").pop();
        if (oldest && /^[a-f0-9]+\tbranch: Created from/.test(oldest)) floor = oldest.split("\t")[0];
      }
    }
    return { resolved, head, floor };
  }

  /** The commit All Changes compares this branch with. */
  start(): Promise<string> { return this.changesBase(); }
  private async changesBase(base?: string): Promise<string> {
    const { resolved, head, floor } = await this.forkPoint(base);
    if (floor) return floor;
    if (!head || (!resolved && await this.noOriginTrackingRefs() &&
        await hasIndependentHeadRoots(args => this.git(args, { readOnly: true })))) return this.emptyTree();
    return head;
  }

  private async comparison(params: Record<string, unknown>): Promise<string[]> {
    const mode = params.mode ?? (params.against === "HEAD" ? "worktree-vs-head" : params.against === "main" ? "base" : "worktree-vs-index");
    switch (mode) {
      case "index-vs-head": return ["--cached"];
      case "worktree-vs-index": return [];
      case "worktree-vs-head": return [await this.headOrEmpty()];
      case "worktree-vs-base": return [await this.changesBase(params.base === undefined ? undefined : safeRef(params.base))];
      case "base": return [await this.changesBase(params.base === undefined ? undefined : safeRef(params.base)), "HEAD"];
      case "refs": {
        const base = safeRef(params.base), { floor, head } = await this.forkPoint(base);
        return [`${floor && floor !== head ? floor : base}...${safeRef(params.head ?? "HEAD")}`];
      }
      case "range": return [safeRef(params.base), safeRef(params.head ?? "HEAD")];
      default: throw new WorkspaceError("VALIDATION_FAILED", "Unknown Git comparison.");
    }
  }

  private async metadata(range: string[], paths: string[] = []): Promise<DiffFileSummary[]> {
    const args = ["--no-ext-diff", "--no-textconv", "--no-color", ...range, "--", ...this.literal(paths)];
    const [names, numbers] = await Promise.all([
      this.git(["diff", "--name-status", "-z", ...args], { readOnly: true }),
      this.git(["diff", "--numstat", "-z", ...args], { readOnly: true }),
    ]);
    const stats = new Map(parseNumstat(numbers).map(file => [file.path, file]));
    return parseNameStatus(names).map(file => ({ ...file, additions: stats.get(file.path)?.additions ?? 0, deletions: stats.get(file.path)?.deletions ?? 0, binary: stats.get(file.path)?.binary ?? false }));
  }

  private async counts(lines = false) {
    const floor = await this.changesBase();
    const [all, raw] = await Promise.all([this.metadata([floor]), this.status({ includeTracking: false })]);
    const conflicts = new Set(raw.conflicted.map(file => file.path));
    const visible = (files: DiffFileSummary[]) => files.filter(file => !conflicts.has(file.path));
    if (!lines) {
      const [uncommitted, staged, unstaged] = await Promise.all([
        this.headOrEmpty().then(head => this.metadata([head])), this.metadata(["--cached"]), this.metadata([]),
      ]);
      const count = (files: DiffFileSummary[], untracked = false) => new Set([...conflicts, ...visible(files).map(file => file.path), ...(untracked ? raw.untracked : [])]).size;
      return { all: count(all, true), uncommitted: count(uncommitted, true), staged: count(staged), unstaged: count(unstaged, true) };
    }
    const result = visible(all).reduce((sum, file) => ({ additions: sum.additions + file.additions, deletions: sum.deletions + file.deletions }), { additions: 0, deletions: 0 });
    // Git counts symlinks/binary files correctly; never read their targets.
    for (const path of raw.untracked) {
      this.scope.path(path);
      const rawStats = await this.git(["diff", "--no-ext-diff", "--no-textconv", "--numstat", "-z", "--no-index", "--", "/dev/null", path], { readOnly: true, allowExitCodes: [1] });
      for (const file of parseNumstat(rawStats)) { result.additions += file.additions; result.deletions += file.deletions; }
    }
    return result;
  }

  /** Read-only text for agents: the Changes view's All comparison (fork
   * point against the worktree, plus untracked files), cut at maxBytes. */
  async agentDiff(input: { stat?: boolean; file?: string }, limits: { maxBytes?: number; gitBytes?: number } = {}): Promise<{ text: string; truncated: boolean }> {
    const maxBytes = limits.maxBytes ?? AGENT_DIFF_MAX_BYTES, gitBytes = limits.gitBytes ?? AGENT_DIFF_GIT_BYTES;
    const paths = input.file === undefined ? [] : [this.scope.relative(input.file)];
    const floor = await this.changesBase();
    const { untracked } = await this.status({ includeTracking: false, ...(paths.length ? { paths } : {}) });
    const stat = async () => {
      const letters: Record<string, string> = { added: "A", modified: "M", deleted: "D", renamed: "R" };
      return [...(await this.metadata([floor], paths)).map(file =>
        `${letters[file.status] ?? "M"} ${file.oldPath ? `${file.oldPath} -> ` : ""}${file.path} ${file.binary ? "(binary)" : `+${file.additions} -${file.deletions}`}\n`),
      ...untracked.map(path => `A ${path} (untracked)\n`)];
    };
    const tooLarge = (error: unknown) => error instanceof WorkspaceError && error.code === "GIT_OUTPUT_TOO_LARGE";
    const parts: string[] = [];
    let truncated = false;
    if (input.stat) parts.push(...await stat());
    else {
      const args = ["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "--no-color", "-U3"];
      try { parts.push(await this.git([...args, floor, "--", ...this.literal(paths)], { readOnly: true, maxBuffer: gitBytes })); }
      catch (error) {
        if (!tooLarge(error)) throw error;
        // An empty tracked section would read as "nothing changed": list the files instead.
        return this.cut([...await stat(), "The full diff is too large to show. Ask for one file at a time with file.\n"].join(""), maxBytes, true);
      }
      let bytes = parts.reduce((sum, part) => sum + Buffer.byteLength(part), 0);
      for (const path of untracked) {
        if (bytes >= maxBytes) { truncated = true; break; }
        this.scope.path(path);
        try {
          const patch = await this.git([...args, "--no-index", "--", "/dev/null", path], { readOnly: true, allowExitCodes: [1], maxBuffer: gitBytes });
          parts.push(patch); bytes += Buffer.byteLength(patch);
        } catch (error) { if (!tooLarge(error)) throw error; truncated = true; }
      }
    }
    return this.cut(parts.join(""), maxBytes, truncated);
  }

  private cut(text: string, maxBytes: number, truncated: boolean): { text: string; truncated: boolean } {
    if (Buffer.byteLength(text) <= maxBytes) return { text, truncated };
    const cut = Buffer.from(text).subarray(0, maxBytes).toString("utf8").replace(/\uFFFD$/, "");
    return { text: cut.slice(0, Math.max(0, cut.lastIndexOf("\n") + 1)) || cut, truncated: true };
  }

  private async read(op: string, params: Record<string, unknown>): Promise<unknown> {
    switch (op) {
      case "git.mergePreview":
        if (this.previewing) return { state: "unknown" };
        this.previewing = true;
        try { return await mergePreview(this.scope.root, params); }
        finally { this.previewing = false; }
      case "git.status": return this.status(params);
      case "git.changeCounts": return this.counts();
      case "git.changeLineCounts": return this.counts(true);
      case "git.hasChanges": return { hasChanges: (await this.counts() as { all: number }).all > 0 };
      case "git.diff": {
        if (params.history !== undefined) {
          // Commit scopes are plain Git comparisons, as in Local (engine/git/history-diff.ts); turn scopes use turn history.
          const history = changesHistorySchema.safeParse(params.history), { history: _history, ...rest } = params;
          if (history.success && history.data.kind === "commits") return this.read("git.diff", { ...rest, mode: "base" });
          if (history.success && history.data.kind === "commit-range") {
            const [, parent] = (await this.git(["rev-list", "--parents", "--max-count=1", safeRef(history.data.from), "--"], { readOnly: true })).trim().split(/\s+/);
            return this.read("git.diff", { ...rest, mode: "range", base: parent ?? await this.emptyTree(), head: safeRef(history.data.to) });
          }
          return this.options.historyDiff?.(params) ?? unsupported();
        }
        const range = await this.comparison(params);
        const paths = [params.filePath, params.oldFilePath].filter(value => value !== undefined).map(value => this.scope.relative(value));
        if (params.fullContext === true && !paths.length) throw new WorkspaceError("VALIDATION_FAILED", "Full context requires a file.");
        let files: DiffFileSummary[] | undefined;
        if (params.summaryLimit !== undefined) {
          const limit = boundedInteger(params.summaryLimit, 100, 100_000); files = await this.metadata(range, paths);
          if (files.length > limit) return { hunks: [], files, summary: true };
        }
        try {
          const patch = await this.git(["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "--no-color", params.fullContext === true ? "-U2147483647" : "-U3", ...whitespace(params), ...range, "--", ...this.literal(paths)], { readOnly: true, maxBuffer: 6 * 1024 * 1024 });
          return { hunks: params.rawPatch === true && params.patchOnly === true ? [] : parseUnifiedDiff(patch), ...(params.rawPatch === true ? { patch } : {}) };
        } catch (error) {
          if (files && error instanceof WorkspaceError && error.code === "GIT_OUTPUT_TOO_LARGE") return { hunks: [], files, summary: true };
          throw error;
        }
      }
      case "git.show": {
        const sha = safeRef(params.sha);
        const [names, patch] = await Promise.all([
          this.git(["diff-tree", "--root", "--no-commit-id", "-r", "--name-status", "-z", sha, "--"], { readOnly: true }),
          this.git(["-c", "core.quotePath=false", "show", "--format=", "--no-ext-diff", "--no-textconv", "--no-color", sha, "--"], { readOnly: true, maxBuffer: 6 * 1024 * 1024 }),
        ]); return { files: parseNameStatus(names), patch };
      }
      case "git.blame": {
        const path = this.scope.relative(params.filePath);
        // A file HEAD has never held has no history; stderr stays in the runner, so ask first.
        if (!(await this.probe(["rev-parse", "--verify", "--quiet", `HEAD:${path}`]))) return EMPTY_GIT_BLAME;
        return parseGitBlame(await this.git([...GIT_BLAME_ARGS, path], { readOnly: true, timeout: 20_000 }));
      }
      case "git.log": {
        const ref = safeRef(params.ref ?? "HEAD"), base = params.base === undefined ? undefined : safeRef(params.base);
        const args = ["log", "-z", "--format=%H%x00%h%x00%B%x00%an%x00%ae%x00%at%x00%P", `--max-count=${boundedInteger(params.limit, 50, 1000, 1)}`, `--skip=${boundedInteger(params.skip, 0, 100_000)}`];
        if (params.since !== undefined) args.push(`--since=@${boundedInteger(params.since, 0, Number.MAX_SAFE_INTEGER) / 1000}`);
        let revision = ref;
        if (base && ref === "HEAD") {
          const { floor, resolved, head } = await this.forkPoint(base, true);
          if (!head || (!floor && (resolved || !await this.noOriginTrackingRefs()))) return { commits: [] };
          if (floor) revision = `${floor}..${ref}`;
        } else {
          if (!(await this.head())) return { commits: [] };
          if (base) {
            const resolved = await this.resolveBaseRef(base);
            if (resolved === base || resolved === `origin/${base}`) revision = `${resolved}..${ref}`;
            else if (resolved || !await this.noOriginTrackingRefs()) return { commits: [] };
          }
        }
        const fields = (await this.git([...args, revision, "--"], { readOnly: true })).split("\0"), commits = [];
        for (let i = 0; i + 6 < fields.length; i += 7) commits.push({ sha: fields[i], abbreviatedSha: fields[i + 1], message: fields[i + 2], authorName: fields[i + 3], authorEmail: fields[i + 4], authorDate: Number(fields[i + 5]) * 1000, parents: fields[i + 6].split(" ").filter(Boolean) });
        return { commits };
      }
      case "git.branches": return { branches: await this.branches(false) };
      case "git.remoteBranches": return { branches: await this.branches(true) };
      case "git.listAllBranches": return this.allBranches();
      case "git.repoBranchCatalog": return this.branchCatalog(params);
      case "git.stashList": return this.stashes();
      case "git.tagList": return (await this.git(["tag", "--list"], { readOnly: true })).split("\n").filter(Boolean);
      default: return unsupported();
    }
  }

  private async allBranches() {
    const [worktreeOutput, refs] = await Promise.all([
      this.git(["worktree", "list", "--porcelain"], { readOnly: true }),
      this.git(["for-each-ref", "--format=%(refname)|%(objectname)|%(committerdate:unix)", "refs/heads/"], { readOnly: true }),
    ]);
    const worktrees = new Map(parseGitWorktrees(worktreeOutput).filter(row => row.branch).map(row => [row.branch, row]));
    return parseGitBranchRefs(refs).map(branch => {
      const checkout = worktrees.get(branch.name), current = checkout?.path === this.scope.root;
      // Only this checkout has a cloud route; a linked VM worktree has none.
      return { ...branch, isCheckedOut: !!checkout, worktreePath: current ? this.scope.root : null, origin: current ? "zeros" : "unknown", prUrl: null };
    });
  }

  private async branchCatalog(params: Record<string, unknown>) {
    const remote = safeRef(params.remote === undefined ? "origin" : reqString(params, "remote").trim());
    const remotes = parseGitRemotes(await this.git(["remote", "-v"], { readOnly: true }), url => githubRemoteRepository(url) !== null);
    const remoteExists = remotes.some(row => row.name === remote);
    const list = async (prefix: string) => parseGitCatalogRefs(await this.git(["for-each-ref", "--format=%(refname)|%(committerdate:unix)", prefix], { readOnly: true }), prefix);
    let branches: ReturnType<typeof parseGitCatalogRefs> = [], detectedDefault: string | null = null, listedRemote: string | null = null;
    if (remoteExists) {
      if (params.fetch === true) await this.git(["fetch", remote], { timeout: 8000 }).catch(() => {});
      branches = await list(`refs/remotes/${remote}/`);
      const prefix = `refs/remotes/${remote}/`, head = await this.probe(["symbolic-ref", "--quiet", `${prefix}HEAD`]);
      if (head?.startsWith(prefix)) detectedDefault = head.slice(prefix.length);
      if (!detectedDefault && params.fetch === true) {
        const output = await this.git(["ls-remote", "--symref", remote, "HEAD"], { readOnly: true, timeout: 5000 }).catch(() => "");
        detectedDefault = /ref:\s+refs\/heads\/(\S+)\s+HEAD/.exec(output)?.[1] ?? null;
      }
      if (branches.length) listedRemote = remote;
    }
    if (!listedRemote) branches = await list("refs/heads/");
    return { remotes, effectiveRemote: "origin", remoteExists, baseExplicit: true, effectiveBase: this.baseBranch,
      detectedDefault, listedRemote, branchSource: listedRemote ? "remote" : "local", branches };
  }

  private async branches(remote: boolean) {
    const prefix = remote ? "refs/remotes/origin/" : "refs/heads/", branch = await this.branch();
    const raw = await this.git(["for-each-ref", "--format=%(refname)%00%(objectname)%00%(committerdate:unix)", prefix], { readOnly: true });
    return raw.split("\n").filter(Boolean).flatMap(line => {
      const [ref, tipSha, date] = line.split("\0"), name = ref.slice(prefix.length);
      if (name === "HEAD") return [];
      return [{ name, tipSha, isCheckedOut: name === branch, worktreePath: !remote && name === branch ? this.scope.root : null, origin: "zeros", lastCommitDate: Number(date) * 1000, prUrl: null }];
    }).sort((a, b) => b.lastCommitDate - a.lastCommitDate);
  }
  private async stashes() {
    return (await this.git(["stash", "list", "--format=%gd%x00%H%x00%ct%x00%gs"], { readOnly: true })).split("\n").filter(Boolean).map((line, index) => {
      const [ref, sha, date, message] = line.split("\0"); return { index, ref, sha, message, date: Number(date) * 1000 };
    });
  }
  private async remote(value: unknown): Promise<string> {
    const remote = safeRef(value ?? "origin");
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(remote) || !(await this.git(["remote"], { readOnly: true })).split("\n").includes(remote)) throw new WorkspaceError("VALIDATION_FAILED", "Choose an existing Git remote.");
    return remote;
  }
  private async requireBranch(): Promise<string> {
    const branch = await this.branch(); if (branch === "HEAD") throw new WorkspaceError("VALIDATION_FAILED", "Check out a branch before this operation."); return branch;
  }
  private async validBranch(value: unknown): Promise<string> {
    const branch = safeRef(value);
    try { await this.git(["check-ref-format", `refs/heads/${branch}`], { readOnly: true }); }
    catch { throw new WorkspaceError("VALIDATION_FAILED", "Invalid Git branch name."); }
    return branch;
  }
  /** A continued GitHub branch can be pushed from several workspaces (each VM is its own clone), so a refusal
   * because it moved says so, as Local does. */
  private async continuedPush(branch: string, push: () => Promise<string>, remote = "origin"): Promise<string> {
    try { return await push(); }
    catch (error) {
      if (error instanceof GitCommandError && error.remoteMoved) {
        // The branch moved: refresh its tracking ref so status reports the new commits and Pull is offered at once.
        await this.git(["fetch", "--no-auto-maintenance", "--no-tags", "--", remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`],
          { timeout: 60_000 }).catch(() => {});
        if (this.scope.workspace.sourceExisting && branch === this.scope.workspace.branch)
          throw new GitCommandError(error.detail, `Someone else pushed to ${branch}. Pull their changes, then push again.`, true);
      }
      throw error;
    }
  }
  private async integration(args: string[]) {
    try { await this.git(args, { timeout: 120_000 }); return { applied: true, conflicts: [] as string[] }; }
    catch (error) {
      const conflicts = (await this.status({ includeTracking: false })).conflicted.map(file => file.path);
      if (!conflicts.length) throw error; return { applied: false, conflicts };
    }
  }

  private async write(op: string, params: Record<string, unknown>): Promise<unknown> {
    switch (op) {
      case "git.reset": {
        const { mode, ref } = validateGitReset({ mode: params.mode, ref: params.ref, confirm: params.confirm }, invalid);
        await this.git(gitResetArgs(mode, safeRef(ref))); return { ok: true };
      }
      case "git.restore": {
        const paths = this.paths(requireGitPaths(params.paths, "restoreFrom", invalid));
        await this.git(gitRestoreArgs({ paths, source: safeRef(params.source), staged: params.staged }, invalid)); return { ok: true };
      }
      case "git.repoBranchCatalog": return this.branchCatalog(params);
      case "git.prepareGithub": {
        const branch = await this.requireBranch(), headSha = await this.head(), baseBranch = this.baseBranch;
        const repository = this.options.githubRepository?.() ?? this.scope.workspace.repository;
        if (branch !== params.branch || baseBranch !== params.baseBranch || !headSha || branch === baseBranch)
          throw new WorkspaceError("GIT_STATE_CHANGED", "The workspace branch changed. Refresh before creating the pull request.");
        if (await this.conflictState()) throw new WorkspaceError("GIT_STATE_CHANGED", "Finish the current Git operation before publishing this branch.");
        const destination = await this.requirePublishedDestination("origin");
        if ((destination === this.options.devFixtureUrl?.() ? this.scope.workspace.repository : githubRemoteRepository(destination))?.toLowerCase() !== repository.toLowerCase())
          throw new WorkspaceError("GITHUB_REMOTE_CHANGED", "Origin no longer points to this workspace's GitHub repository. Refresh its connection before publishing.");
        // Capture the commit and destination: a terminal edit of HEAD or origin
        // during the request cannot silently publish a different branch/repo.
        await this.continuedPush(branch, async () => {
          const output = await this.git(["push", "--porcelain", "--", destination, `${headSha}:refs/heads/${branch}`], { timeout: 120_000 });
          await this.recordPublication(output, branch, destination);
          return output;
        });
        const currentDestination = (await this.git(["remote", "get-url", "--push", "--all", "origin"], { readOnly: true })).trim();
        if (destination !== currentDestination || branch !== await this.branch() || headSha !== await this.head() || baseBranch !== this.baseBranch ||
          repository !== (this.options.githubRepository?.() ?? this.scope.workspace.repository))
          throw new WorkspaceError("GIT_STATE_CHANGED", "The commit was pushed, but the checkout changed. Refresh before creating the pull request.");
        await this.git(["update-ref", `refs/remotes/origin/${branch}`, headSha]);
        await this.git(["branch", `--set-upstream-to=origin/${branch}`, branch]);
        return { branch, baseBranch, headSha };
      }
      case "git.clean": {
        const paths = this.paths(params.paths), literal = this.literal(paths);
        if (!paths.length || params.confirm !== true) throw new WorkspaceError("VALIDATION_FAILED", "Cleaning requires confirmed, explicit file paths.");
        const untracked = new Set((await this.git(["ls-files", "--others", "--exclude-standard", "-z", "--", ...literal], { readOnly: true })).split("\0").filter(Boolean));
        if (paths.some(path => !untracked.has(path))) throw new WorkspaceError("VALIDATION_FAILED", "Only untracked files can be cleaned.");
        const checked = new CheckedFiles(this.scope), handles = [];
        try {
          // This file action never expands directories or pathspec programs.
          // Validate the whole batch, including symlink resolution, first.
          for (const path of paths) handles.push(await checked.file(path));
          for (const handle of handles) await checked.assertDescriptor(handle);
          const output = await this.git(["clean", "-f", "--", ...literal]);
          return { removed: output.split("\n").map(line => line.replace(/^Removing /, "").trim()).filter(Boolean) };
        } finally { await Promise.all(handles.map(handle => handle.close())); }
      }
      case "git.stage": case "git.unstage": case "git.discard": {
        const paths = this.paths(params.paths); if (!paths.length) return { ok: true };
        const literal = this.literal(paths);
        if (op === "git.stage") await this.git(["add", "-A", "--", ...literal]);
        else if (op === "git.unstage") await this.git(["reset", "HEAD", "--", ...literal]);
        else {
          // Even literal pathspecs expand directories. Check the whole batch
          // before restoring the index, replacing files or cleaning anything.
          const unsafe = new WorkspaceError("GIT_STATE_CHANGED", "Discarding could delete other files.");
          const present = new Set<string>();
          const parents = new Set<string>();
          const checked = new CheckedFiles(this.scope);
          for (const path of paths) {
            const folder = dirname(path);
            for (let parent = folder; parent !== "."; parent = dirname(parent)) parents.add(parent);
            // Even an in-workspace parent link would itself be replaced by restore.
            const info = await (async () => {
              if (folder === ".") return lstat(this.scope.path(path));
              const handle = await checked.directory(folder, false, "reject");
              try { return await lstat(join(descriptorPath(handle), basename(path))); }
              finally { await handle.close(); }
            })().catch(error => {
              if (error.code === "ENOTDIR" || error.code === "ELOOP") throw unsafe;
              if (error.code !== "ENOENT") throw error;
            });
            if (info?.isDirectory()) throw unsafe;
            if (info) present.add(path);
          }
          // A trailing slash matches indexed children even after the folder is gone.
          const folders = this.literal(paths.map(path => path + "/"));
          if (await this.git(["ls-files", "--cached", "-z", "--", ...folders], { readOnly: true })) throw unsafe;

          // Filtering by the old name alone hides a rename as a deletion.
          const status = await this.status({ includeTracking: false }, { keepContext: true });
          const untracked = new Set(status.untracked);
          for (const file of status.staged) {
            if (file.oldPath && present.has(file.oldPath)) throw unsafe;
            if (file.status !== "deleted" && parents.has(file.path)) throw unsafe;
            untracked.delete(file.path);
          }
          const tracked = paths.filter(path => !untracked.has(path));
          const clean = paths.filter(path => untracked.has(path));
          if (tracked.length) {
            // Only a missing HEAD (exit 1) means the checkout has no first
            // commit. A failed lookup must never turn a restore into deletion.
            const head = await this.run("git", ["rev-parse", "--verify", "--quiet", "HEAD"], { readOnly: true, allowExitCodes: [1] });
            const source = head.code === 1 ? await this.emptyTree() : head.stdout.trim();
            await this.git(["restore", `--source=${source}`, "--staged", "--worktree", "--", ...this.literal(tracked)]);
          }
          if (clean.length) await this.git(["clean", "-f", "--", ...this.literal(clean)]);
        }
        return { ok: true };
      }
      case "git.commit": {
        const message = reqString(params, "message"), files = params.files === undefined ? [] : this.paths(params.files);
        if (files.length) {
          const status = await this.status({ includeTracking: false });
          const removed = new Set(status.staged.flatMap(change =>
            change.oldPath ? [change.oldPath] : change.status === "deleted" ? [change.path] : []));
          const untracked = new Set(status.untracked);
          const stage = files.filter(path => !removed.has(path) || untracked.has(path));
          if (stage.length) await this.git(["add", "-A", "--", ...this.literal(stage)]);
        }
        await this.assertLfsCommitSupported(files);
        await this.git(["commit", ...(params.amend === true ? ["--amend"] : []), "-F", "-", ...(files.length ? ["--only", "--", ...this.literal(files)] : [])], { input: message + "\n", timeout: 120_000 });
        return { sha: await this.head(), branch: await this.branch() };
      }
      case "git.push": {
        if (params.firstCommitTo !== undefined) {
          const unavailable = "The remote is no longer empty or its default branch changed. Refresh Git and try again.";
          const destination = await this.pushDestination("origin");
          const repository = this.options.githubRepository?.() ?? this.scope.workspace.repository;
          if (!destination || destination.repository?.toLowerCase() !== repository.toLowerCase() ||
              (destination.empty && destination.branch !== params.firstCommitTo) || (params.remote !== undefined && params.remote !== "origin"))
            throw invalid(unavailable);
          const target = await this.validBranch(params.firstCommitTo);
          const ref = `refs/heads/${target}`, remoteRef = `origin/${target}`;
          const fetchDefault = async () => {
            try {
              await this.git(["fetch", "--no-tags", "--", destination.url, `+${ref}:refs/remotes/${remoteRef}`], { timeout: 10_000 });
            } catch { return false; }
            await this.probe(["remote", "set-head", "origin", target]);
            return true;
          };
          const race = () => new WorkspaceError("FIRST_PUSH_RACE", `Another push created ${target}. Rebase onto ${remoteRef} to continue with a pull request.`);
          if (!destination.empty) throw await fetchDefault() ? race() : invalid(unavailable);
          await this.requireBranch();
          const head = await this.head();
          if (!head || !await this.probe(["ls-tree", "--name-only", head]))
            throw invalid("Commit your first file before pushing.");
          try {
            await this.git(["push", "--no-follow-tags", `--force-with-lease=${ref}:`, "--", destination.url, `${head}:${ref}`], { timeout: 120_000 });
          } catch (error) {
            if (error instanceof GitCommandError && error.detail === "protected_branch")
              throw invalid(`GitHub rules blocked the first push to ${target}. Ask a repository administrator to seed the default branch or allow the initial push.`);
            if (error instanceof GitCommandError && error.detail === "remote_rejected" && await fetchDefault()) throw race();
            throw error;
          }
          if (await fetchDefault()) await this.rememberPush("origin", target, destination.url, head);
          if (this.baseBranch !== target) await this.options.setBaseBranch?.(target);
          return { remoteRef, ahead: 0, behind: 0, publishedFirstCommit: true, firstCommitRepository: destination.repository };
        }
        const remote = await this.remote(params.remote);
        const destination = await this.pushDestination(remote, { allowMultiple: true, localRefsFirst: true });
        if (!destination)
          throw new WorkspaceError("FIRST_PUSH_PROBE_UNAVAILABLE", "Couldn't check the repository. Try again.");
        if (destination.empty && destination.multiple)
          throw invalid("Seed each empty push destination's default branch or remove the empty mirror from this remote.");
        if (destination.empty)
          throw invalid(`Push the first commit to ${destination.branch ?? "the repository's default branch"} first`);
        const branch = await this.requireBranch();
        // A qualified source, so a tag of the same name never makes it ambiguous; no destination, so Git still applies
        // a configured remote.<name>.push mapping.
        const output = await this.continuedPush(branch, () => this.git(["push", "--porcelain", ...(params.setUpstream === false ? [] : ["-u"]), ...(params.force === true ? ["--force-with-lease"] : []), remote, `refs/heads/${branch}`], { timeout: 120_000 }), remote);
        if (!destination.multiple) {
          await this.rememberPush(remote, branch, destination.url);
          if (remote === "origin" && (await this.probe(["remote", "get-url", "--push", "--all", remote])) === destination.url)
            await this.recordPublication(output, branch, destination.url);
        }
        const [behind = 0, ahead = 0] = (await this.probe(["rev-list", "--left-right", "--count", `${remote}/${branch}...HEAD`]) ?? "0 0").split(/\s+/).map(Number);
        return { remoteRef: `${remote}/${branch}`, ahead, behind };
      }
      case "git.fetch": {
        const remote = await this.remote(params.remote);
        await this.git(["fetch", ...(params.prune === true ? ["--prune"] : []), ...(params.unshallow === true ? ["--unshallow"] : []), remote], { timeout: 120_000 });
        return { ok: true };
      }
      case "git.pull": {
        const remote = await this.remote(params.remote), branch = await this.requireBranch();
        if (params.strategy !== undefined && params.strategy !== "merge" && params.strategy !== "rebase") throw new WorkspaceError("VALIDATION_FAILED", "Invalid pull strategy.");
        const strategy = params.strategy ?? await configuredPullStrategy(branch, args => this.git(args, { readOnly: true }));
        return this.integration(["pull", strategy === "merge" ? "--no-rebase" : "--rebase", ...(params.autoStash === true ? ["--autostash"] : []), remote, `refs/heads/${branch}`]);
      }
      case "git.rebase": return this.integration(["rebase", ...(params.autoStash === true ? ["--autostash"] : []), safeRef(params.ontoBranch)]);
      case "git.merge": return this.integration(["merge", "--no-edit", ...(params.noFF === true ? ["--no-ff"] : []), safeRef(params.branch)]);
      case "git.cherryPick": return this.integration(["cherry-pick", safeRef(params.sha)]);
      case "git.revert": return this.integration(["revert", "--no-edit", safeRef(params.sha)]);
      case "git.continue": case "git.abort": {
        const state = await this.conflictState();
        if (!state) return { applied: false, conflicts: [] };
        return this.integration([state, op === "git.abort" ? "--abort" : "--continue"]);
      }
      case "git.checkoutBranch": {
        const branch = await this.validBranch(params.branchName);
        const exists = await this.probe(["show-ref", "--verify", `refs/heads/${branch}`]);
        await this.git(["switch", ...(!exists && params.createIfMissing === true ? ["-c", branch] : ["--", branch])]); return { ok: true };
      }
      case "git.createBranch": {
        await this.git(["switch", "-c", await this.validBranch(params.newBranchName), safeRef(params.sourceBranch)]); return { ok: true };
      }
      case "git.renameBranch": {
        const current = await this.requireBranch(), prefix = current.slice(0, current.lastIndexOf("/") + 1), input = reqString(params, "newName");
        if (typeof params.expectedBranch === "string" && current !== params.expectedBranch) {
          throw new WorkspaceError("VALIDATION_FAILED", "The checked-out branch changed.");
        }
        const slug = prefix && input.startsWith(prefix) ? input.slice(prefix.length) : input;
        if (!/^[a-zA-Z][a-zA-Z0-9-]{2,48}$/.test(slug)) throw new WorkspaceError("VALIDATION_FAILED", "Use 3–49 letters, numbers or hyphens, starting with a letter.");
        const branch = await this.validBranch(prefix + slug);
        // Naming a branch after its task never moves a branch GitHub, a pull request or another workspace already knows.
        if (params.unpublishedOnly === true && branch !== current) {
          const remotes = (await this.probe(["remote"]))?.split("\n").filter(Boolean) ?? [];
          const known = async (name: string) => (await Promise.all(remotes.map(remote => this.probe(["show-ref", "--verify", `refs/remotes/${remote}/${name}`])))).some(Boolean);
          if (await this.probe(["config", "--get", `branch.${current}.remote`]) || await known(current))
            throw new WorkspaceError("VALIDATION_FAILED", "The branch is already pushed.");
          if (await this.probe(["show-ref", "--verify", `refs/heads/${branch}`]) || await known(branch))
            throw new WorkspaceError("VALIDATION_FAILED", "A branch with that name already exists.");
        }
        if (branch !== current) await this.git(["branch", "-m", "--", current, branch]);
        return { ok: true, branch };
      }
      case "git.changeTarget": {
        if (!this.options.setBaseBranch) return unsupported();
        const baseBranch = await this.validBranch(params.newTarget);
        let conflicts: string[] = [];
        if (params.rebase === true) {
          const target = await this.probe(["show-ref", "--verify", `refs/heads/${baseBranch}`]) ? baseBranch : `origin/${baseBranch}`;
          conflicts = (await this.integration(["rebase", "--autostash", target])).conflicts;
        }
        await this.options.setBaseBranch(baseBranch); return { baseBranch, conflicts };
      }
      case "git.deleteBranch": await this.git(["branch", params.force === true ? "-D" : "-d", await this.validBranch(params.branchName)]); return { ok: true };
      case "git.stashSave": {
        const before = await this.probe(["rev-parse", "--verify", "refs/stash"]);
        await this.git(["stash", "push", "--include-untracked", ...(params.message === undefined ? [] : ["-m", reqString(params, "message")])]);
        const after = await this.probe(["rev-parse", "--verify", "refs/stash"]); return { stashRef: after !== before ? after : null };
      }
      case "git.stashPop": case "git.stashApply": case "git.stashDrop": {
        const input = safeRef(params.stashRef), stash = (await this.stashes()).find(stash => stash.ref === input || stash.sha === input);
        if (op === "git.stashDrop") { if (!stash) throw new WorkspaceError("VALIDATION_FAILED", "The stash is no longer in the list."); await this.git(["stash", "drop", stash.ref]); return { ok: true }; }
        const result = await this.integration(["stash", op === "git.stashPop" && stash ? "pop" : "apply", stash?.ref ?? input]);
        return { conflicts: result.conflicts };
      }
      case "git.tagCreate": {
        const name = safeRef(params.name); await this.git(["check-ref-format", `refs/tags/${name}`], { readOnly: true });
        await this.git(["tag", ...(params.message === undefined ? [] : ["-a", "-m", reqString(params, "message")]), name, safeRef(params.ref ?? "HEAD")]); return { ok: true };
      }
      case "git.tagDelete": await this.git(["tag", "-d", safeRef(params.name)]); return { ok: true };
      default: return unsupported();
    }
  }
}
