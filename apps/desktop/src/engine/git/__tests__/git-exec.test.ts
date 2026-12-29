// Unit + integration coverage for runGit's transient-lock retry. The retry
// exists because "Local main" is now an editable workspace: multiple agents
// can run in the SAME checkout and briefly contend for .git/index.lock, and
// git exits non-zero without mutating anything when it can't take the lock.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import path from "node:path";

import {
  classifyGitTransportError,
  gitTransportRemediation,
  isGitLockContention,
  runFile,
  runGit,
} from "../git-exec";
import {
  closeGitCredentialBrokerForTesting,
  hasAmbientGitHubCredential,
  prepareGitCredentialInvocation,
  prepareGitCredentialShellEnvironment,
  refreshGitCredentialAfterAuthenticationFailure,
  setAgentGitCredentials,
  setGitCredentialSourceForTesting,
  withoutAgentGitCredentialBroker,
} from "../credential-broker";
import * as gitPrograms from "../git-programs";
import { randomBytes } from "node:crypto";
import { CloneProgress } from "../clone-progress";
import { cloneRepo } from "../init-clone";
import {
  answerGithubHttpsOffer,
  setGithubHttpsBaseForTesting,
  setGithubHttpsStorePathForTesting,
} from "../github-https-fallback";

// A made-up home needs a short path: Zeros' sockets lie in it.
const shortTemp = process.platform === "win32" ? tmpdir() : "/tmp";

const execFileAsync = promisify(execFile);

async function withSystemConfigGitShim<T>(opts: {
  directory: string;
  home: string;
  locale: string;
  mode: "missing" | "malformed" | "denied";
  interceptClone?: boolean;
  run: (logs: { configLocale: string; cloneLocale: string }) => Promise<T>;
}): Promise<T> {
  const realGit = (await execFileAsync("which", ["git"])).stdout.trim();
  const bin = path.join(opts.directory, "system-config-git-bin");
  const configLocale = path.join(opts.directory, "system-config-locale");
  const cloneLocale = path.join(opts.directory, "clone-locale");
  const keys = [
    "PATH",
    "LC_ALL",
    "HOME",
    "XDG_CONFIG_HOME",
    "ZEROS_TEST_REAL_GIT",
    "ZEROS_TEST_SYSTEM_CONFIG_MODE",
    "ZEROS_TEST_CONFIG_LOCALE_LOG",
    "ZEROS_TEST_CLONE_LOCALE_LOG",
    "ZEROS_TEST_INTERCEPT_CLONE",
  ];
  const previous = Object.fromEntries(
    keys.map((key) => [key, process.env[key]]),
  );
  await mkdir(bin, { recursive: true });
  const executable = path.join(bin, "git");
  await writeFile(
    executable,
    `#!/bin/sh
if [ "\${1:-}" = "config" ] && [ "\${2:-}" = "--system" ]; then
  printf '%s' "\${LC_ALL:-}" > "$ZEROS_TEST_CONFIG_LOCALE_LOG"
  case "\${ZEROS_TEST_SYSTEM_CONFIG_MODE:-missing}" in
    missing)
      case "\${LC_ALL:-}" in
        C) printf '%s\\n' "fatal: unable to read config file '/isolated/system.gitconfig': No such file or directory" >&2 ;;
        fr*) printf '%s\\n' "fatal: lecture du fichier de configuration '/isolated/system.gitconfig' impossible" >&2 ;;
        de*) printf '%s\\n' "fatal: Konnte Konfigurationsdatei '/isolated/system.gitconfig' nicht lesen." >&2 ;;
        *) printf '%s\\n' "fatal: unable to read config file '/isolated/system.gitconfig': No such file or directory" >&2 ;;
      esac
      ;;
    malformed) printf '%s\\n' "fatal: bad config line 1 in '/isolated/system.gitconfig'" >&2 ;;
    denied) printf '%s\\n' "fatal: unable to read config file '/isolated/system.gitconfig': Permission denied" >&2 ;;
  esac
  exit 128
fi
for arg in "$@"; do
  if [ "$arg" = "clone" ]; then
    printf '%s' "\${LC_ALL:-}" > "$ZEROS_TEST_CLONE_LOCALE_LOG"
    if [ "\${ZEROS_TEST_INTERCEPT_CLONE:-}" = "1" ]; then
      printf '%s\\n' "fatal: clone intercepted for test" >&2
      exit 128
    fi
    break
  fi
done
exec "$ZEROS_TEST_REAL_GIT" "$@"
`,
    "utf8",
  );
  await chmod(executable, 0o700);

  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
  process.env.LC_ALL = opts.locale;
  process.env.HOME = opts.home;
  delete process.env.XDG_CONFIG_HOME;
  process.env.ZEROS_TEST_REAL_GIT = realGit;
  process.env.ZEROS_TEST_SYSTEM_CONFIG_MODE = opts.mode;
  process.env.ZEROS_TEST_CONFIG_LOCALE_LOG = configLocale;
  process.env.ZEROS_TEST_CLONE_LOCALE_LOG = cloneLocale;
  process.env.ZEROS_TEST_INTERCEPT_CLONE = opts.interceptClone ? "1" : "0";
  try {
    return await opts.run({ configLocale, cloneLocale });
  } finally {
    for (const key of keys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("redacted Git permission remediation", () => {
  it.each([
    "error: open('/private/fixture/path'): Permission denied",
    "fatal: Unable to create '/private/fixture/index.lock': Operation not permitted",
    "error: insufficient permission for adding an object to repository database",
  ])("describes filesystem access failures without exposing their stderr", (stderr) => {
    expect(gitTransportRemediation("GIT_COMMAND_FAILED", stderr)).toBe("Workspace file permissions need repair.");
  });
  it("keeps authentication and unrelated failures distinct", () => {
    expect(gitTransportRemediation("NOT_AUTHENTICATED", "Permission denied (publickey).")).toMatch(/GitHub refused/);
    expect(gitTransportRemediation("GIT_COMMAND_FAILED", "Permission denied (publickey).")).toBeUndefined();
    expect(gitTransportRemediation("GIT_COMMAND_FAILED", "fatal: invalid ref")).toBeUndefined();
  });
});

async function serveGitHttpBackend(opts: {
  req: IncomingMessage;
  res: ServerResponse;
  projectRoot: string;
  delay?: number;
}): Promise<void> {
  const requestUrl = new URL(opts.req.url ?? "/", "http://localhost");
  const child = spawn("git", ["http-backend"], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: opts.projectRoot,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: requestUrl.pathname,
      QUERY_STRING: requestUrl.search.slice(1),
      REQUEST_METHOD: opts.req.method ?? "GET",
      CONTENT_TYPE: opts.req.headers["content-type"] ?? "",
      CONTENT_LENGTH: opts.req.headers["content-length"] ?? "",
      REMOTE_USER: "x-access-token",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  opts.req.pipe(child.stdin);

  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  if (exitCode !== 0) {
    opts.res.statusCode = 500;
    opts.res.end(Buffer.concat(stderr).toString("utf8"));
    return;
  }

  const response = Buffer.concat(stdout);
  let headerEnd = response.indexOf("\r\n\r\n");
  let separatorLength = 4;
  if (headerEnd < 0) {
    headerEnd = response.indexOf("\n\n");
    separatorLength = 2;
  }
  if (headerEnd < 0) {
    opts.res.statusCode = 500;
    opts.res.end("git http-backend returned no CGI headers");
    return;
  }

  const headerText = response.subarray(0, headerEnd).toString("utf8");
  for (const line of headerText.split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator < 1) continue;
    const name = line.slice(0, separator);
    const value = line.slice(separator + 1).trim();
    if (name.toLowerCase() === "status") {
      opts.res.statusCode = Number.parseInt(value, 10);
    } else {
      opts.res.setHeader(name, value);
    }
  }
  const body = response.subarray(headerEnd + separatorLength);
  if (opts.delay && opts.req.method === "POST") {
    const step = Math.ceil(body.length / 130);
    for (let i = 0; i < body.length && !opts.res.destroyed; i += step) {
      opts.res.write(body.subarray(i, i + step));
      await new Promise(resolve => setTimeout(resolve, opts.delay));
    }
    opts.res.end();
  } else opts.res.end(body);
}

async function startAuthenticatedGitServer(opts: {
  beforeChallenge?: () => void;
  projectRoot: string;
  password: string;
}): Promise<{
  url: string;
  observed: Array<{ username: string; password: string }>;
  requests: string[];
  close(): Promise<void>;
}> {
  const observed: Array<{ username: string; password: string }> = [];
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    requests.push(req.url ?? "/");
    const authorization = req.headers.authorization;
    if (!authorization?.startsWith("Basic ")) {
      opts.beforeChallenge?.();
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="Zeros test"' });
      res.end("authentication required");
      return;
    }
    const decoded = Buffer.from(authorization.slice(6), "base64").toString(
      "utf8",
    );
    const separator = decoded.indexOf(":");
    const credential = {
      username: separator >= 0 ? decoded.slice(0, separator) : decoded,
      password: separator >= 0 ? decoded.slice(separator + 1) : "",
    };
    observed.push(credential);
    if (
      credential.username !== "x-access-token" ||
      credential.password !== opts.password
    ) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="Zeros test"' });
      res.end("bad credential");
      return;
    }
    await serveGitHttpBackend({
      req,
      res,
      projectRoot: opts.projectRoot,
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("test git server did not bind a TCP port");
  }
  return {
    url: `http://127.0.0.1:${address.port}/remote.git`,
    observed,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

describe("isGitLockContention", () => {
  it("matches transient lock contention (safe to retry)", () => {
    expect(
      isGitLockContention(
        "fatal: Unable to create '/r/.git/index.lock': File exists.",
      ),
    ).toBe(true);
    expect(
      isGitLockContention(
        "Another git process seems to be running in this repository, e.g.\nan editor opened by 'git commit'.",
      ),
    ).toBe(true);
    expect(
      isGitLockContention(
        "error: cannot lock ref 'refs/heads/main': unable to",
      ),
    ).toBe(true);
    expect(
      isGitLockContention(
        "fatal: Unable to create '/r/.git/refs/heads/x.lock': File exists",
      ),
    ).toBe(true);
    expect(
      isGitLockContention("error: could not lock config file .git/config"),
    ).toBe(true);
  });

  it("does NOT match real failures (must surface, never retry)", () => {
    expect(
      isGitLockContention("error: pathspec 'x' did not match any file(s)"),
    ).toBe(false);
    expect(
      isGitLockContention("CONFLICT (content): Merge conflict in a.txt"),
    ).toBe(false);
    expect(isGitLockContention("nothing to commit, working tree clean")).toBe(
      false,
    );
    expect(isGitLockContention("fatal: not a git repository")).toBe(false);
    expect(isGitLockContention("")).toBe(false);
  });
});

describe("classifyGitTransportError", () => {
  it.each([
    "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
    "fatal: could not read Password for 'https://github.com': No such device or address",
    "remote: Invalid username or password.\nfatal: Authentication failed",
    "git@github.com: Permission denied (publickey).",
    "remote: HTTP Basic: Access denied",
    // GitHub answers a revoked token — and a repo outside the GitHub App's
    // installation — with "not found", never a 403. This is the most common
    // shape an auth failure actually takes, and missing it cost the reconnect
    // affordance and the one-shot rotation retry.
    "remote: Repository not found.\nfatal: repository 'https://github.com/o/r.git/' not found",
    "remote: Write access to repository not granted.",
    "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 403",
  ])("recognizes authentication failures: %s", (stderr) => {
    expect(classifyGitTransportError(stderr)).toBe("NOT_AUTHENTICATED");
  });

  it.each([
    "fatal: unable to access: Could not resolve host: github.com",
    "fatal: unable to access: Failed to connect to github.com",
    "ssh: connect to host github.com port 22: Network is unreachable",
    "fatal: unable to access: Operation timed out",
    "fatal: unable to access 'https://github.com/o/r.git/': server certificate verification failed. CAfile: none",
    "fatal: the remote end hung up unexpectedly\nerror: RPC failed; curl 56 recv failure",
    "fatal: early EOF",
    "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 503",
  ])("recognizes network failures: %s", (stderr) => {
    expect(classifyGitTransportError(stderr)).toBe("NETWORK_ERROR");
  });

  it("leaves unrelated git failures to the caller", () => {
    expect(
      classifyGitTransportError(
        "error: failed to push some refs because the tip is behind",
      ),
    ).toBeUndefined();
  });

  // These used to be read as auth failures, which both told the user to
  // reconnect GitHub and triggered a GitHub App refresh-token rotation for a
  // failure that had nothing to do with credentials.
  it.each([
    "error: unable to unlink old 'src/a.ts': Permission denied",
    "error: object file .git/objects/40/3f9e is empty",
    "fatal: pack has 401 unresolved deltas",
  ])("does not read a local failure as an auth failure: %s", (stderr) => {
    expect(classifyGitTransportError(stderr)).not.toBe("NOT_AUTHENTICATED");
  });
});

describe("runFile — Bun native subprocess boundary", () => {
  // These count the processes of one call. ./git-programs.test.ts covers Git's program folder.
  beforeEach(() => { vi.spyOn(gitPrograms, "gitProgramFolder").mockResolvedValue("/programs"); });

  it("carries fixed permission remediation through the renderer's existing Git error contract", async () => {
    const spawn = vi.fn((command: string[]) => {
      const failed = command.includes("--no-pager");
      return { stdout: new Response("").body,
        stderr: new Response(failed ? "error: open('/private/fixture/source'): Permission denied" : "").body,
        exited: Promise.resolve(failed ? 128 : 0), signalCode: null, killed: false, kill: vi.fn() };
    });
    vi.stubGlobal("Bun", { spawn });
    await expect(runGit("/fixture/git-permission", ["diff", "HEAD"])).rejects.toMatchObject({
      code: "GIT_COMMAND_FAILED", message: "git diff HEAD failed", remediation: "Workspace file permissions need repair.",
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("uses Bun.spawn with bounded pipes, timeout, env, and binary stdin", async () => {
    const spawn = vi.fn(
      (_command: string[], _options: Record<string, unknown>) => ({
        stdout: new Response("native stdout").body,
        stderr: new Response("native stderr").body,
        exited: Promise.resolve(0),
        signalCode: null,
        killed: false,
      }),
    );
    vi.stubGlobal("Bun", { spawn });

    await expect(
      runFile("git", ["status", "--short"], {
        cwd: "/tmp/example",
        env: { PATH: "/usr/bin" },
        input: "patch body",
        maxBufferBytes: 1234,
        timeoutMs: 5678,
      }),
    ).resolves.toEqual({
      stdout: "native stdout",
      stderr: "native stderr",
    });

    expect(spawn).toHaveBeenCalledOnce();
    const [command, options] = spawn.mock.calls[0]!;
    expect(command).toEqual([expect.stringMatching(/\/git$/), "status", "--short"]);
    expect(options).toMatchObject({
      cwd: "/tmp/example",
      env: { PATH: "/usr/bin" },
      stdout: "pipe",
      stderr: "pipe",
      maxBuffer: 1234,
      timeout: 5678,
      killSignal: "SIGKILL",
    });
    expect(new TextDecoder().decode(options.stdin as Uint8Array)).toBe(
      "patch body",
    );
  });

  it("retains exit details when a native subprocess fails", async () => {
    const spawn = vi.fn(
      (_command: string[], _options: Record<string, unknown>) => ({
        stdout: new Response("partial output").body,
        stderr: new Response("fatal: worktree is locked").body,
        exited: Promise.resolve(7),
        signalCode: null,
        killed: false,
      }),
    );
    vi.stubGlobal("Bun", { spawn });

    await expect(runFile("git", ["worktree", "remove"])).rejects.toMatchObject({
      code: 7,
      signal: null,
      killed: false,
      stdout: "partial output",
      stderr: "fatal: worktree is locked",
    });
  });

  it("labels a native subprocess killed at its output cap", async () => {
    vi.stubGlobal("Bun", {
      spawn: vi.fn(() => ({
        // Bun may truncate the readable stream at exactly maxBuffer even
        // though the child emitted the byte that triggered termination.
        stdout: new Response("1234").body,
        stderr: new Response("").body,
        exited: Promise.resolve(137),
        signalCode: "SIGKILL",
        killed: true,
      })),
    });

    await expect(
      runFile("git", ["diff"], { maxBufferBytes: 4 }),
    ).rejects.toMatchObject({
      code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
      signal: "SIGKILL",
      killed: true,
    });
  });

  it("kills a Bun subprocess when its owning capability is aborted", async () => {
    let finish!: (code: number) => void;
    const exited = new Promise<number>((resolve) => {
      finish = resolve;
    });
    const kill = vi.fn(() => finish(137));
    const spawn = vi.fn(() => ({
      stdout: new Response("").body,
      stderr: new Response("").body,
      exited,
      signalCode: "SIGKILL",
      killed: true,
      kill,
    }));
    vi.stubGlobal("Bun", { spawn });
    const controller = new AbortController();
    const running = runFile("git", ["fetch", "origin"], {
      signal: controller.signal,
    });

    await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
    controller.abort(new Error("capability revoked"));

    await expect(running).rejects.toThrow("capability revoked");
    expect(kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("cancels a Node subprocess through AbortSignal", async () => {
    vi.stubGlobal("Bun", undefined);
    const controller = new AbortController();
    const running = runFile(
      process.execPath,
      ["-e", "setInterval(() => undefined, 1000)"],
      { signal: controller.signal, timeoutMs: 5_000 },
    );
    controller.abort(new Error("capability revoked"));

    await expect(running).rejects.toMatchObject({ name: "AbortError" });
  });

  it.each([0, 7])("preserves exit %i when a Node subprocess closes stdin before reading its input", async (code) => {
    vi.stubGlobal("Bun", undefined);
    const running = runFile(process.execPath, ["-e", `process.stdout.write('result'); process.stderr.write('diagnostic'); process.exit(${code})`], {
      // Larger than the pipe buffer so early exit deterministically breaks
      // the pending write, as git check-ignore can do during watcher teardown.
      input: "x".repeat(4 * 1024 * 1024), timeoutMs: 5_000,
    });
    if (code === 0) await expect(running).resolves.toEqual({ stdout: "result", stderr: "diagnostic" });
    else await expect(running).rejects.toMatchObject({ code, stdout: "result", stderr: "diagnostic" });
  });
});

describe("runGit — transient lock retry", () => {
  let dir: string;
  let repo: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(shortTemp, "gitexec-"));
    repo = path.join(dir, "repo");
    await mkdir(repo, { recursive: true });
    await execFileAsync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    await execFileAsync("git", ["config", "user.email", "t@t"], { cwd: repo });
    await execFileAsync("git", ["config", "user.name", "t"], { cwd: repo });
    await writeFile(path.join(repo, "a.txt"), "a\n");
    await execFileAsync("git", ["add", "."], { cwd: repo });
    await execFileAsync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
  });

  afterEach(async () => {
    delete process.env.ZEROS_TEST_GIT_SSH_COMMAND;
    setGitCredentialSourceForTesting(null);
    setAgentGitCredentials("zeros");
    await closeGitCredentialBrokerForTesting();
    try {
      await rm(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  it("a cancel doesn't wait for Git's settings, and who else waits for the same lookup still gets them", async () => {
    const bin = path.join(dir, "bin"), asked = path.join(dir, "asked"), answer = path.join(dir, "answer"), before = process.env.PATH;
    const realGit = (await execFileAsync("which", ["git"])).stdout.trim();
    await mkdir(bin);
    await writeFile(path.join(bin, "git"), `#!/bin/sh
case " $* " in *" --show-origin "*) echo asked >> "${asked}"; while [ ! -e "${answer}" ]; do sleep 0.02; done ;; esac
exec "${realGit}" "$@"
`);
    await chmod(path.join(bin, "git"), 0o700);
    process.env.PATH = `${bin}${path.delimiter}${before ?? ""}`;
    try {
      const cancel = new AbortController(), stopped = runGit(repo, ["rev-parse", "HEAD"], { signal: cancel.signal }).catch((error: unknown) => error);
      await vi.waitFor(() => stat(asked), { timeout: 5_000 });
      const other = runGit(repo, ["rev-parse", "HEAD"]), reason = new Error("no longer needed");
      cancel.abort(reason);
      expect(await stopped).toBe(reason);
      await writeFile(answer, "");
      expect((await other).stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
      expect(await readFile(asked, "utf8")).toBe("asked\n");
    } finally {
      await writeFile(answer, "");
      process.env.PATH = before;
    }
  });

  it("keeps the original grant available when a clone needs it after six minutes", async () => {
    await execFileAsync("git", ["clone", "--bare", repo, path.join(dir, "remote.git")]);
    setAgentGitCredentials("own");
    setGitCredentialSourceForTesting({
      supports: ({ host }) => host === "127.0.0.1",
      async getCredential() { return { username: "x-access-token", password: "fixture" }; },
    });
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const progress = new CloneProgress(() => {});
    const beforeChallenge = vi.fn(() => {
      for (let i = 0; i < 36; i++) {
        vi.advanceTimersByTime(10_000);
        progress.feed("remote: Counting objects\r");
      }
    });
    const server = await startAuthenticatedGitServer({ projectRoot: dir, password: "fixture", beforeChallenge });
    try {
      await expect(cloneRepo({ url: server.url, parentFolder: dir }, progress)).resolves.toMatchObject({ defaultBranch: "main" });
      expect(beforeChallenge).toHaveBeenCalled();
      expect(server.observed).not.toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      await server.close();
    }
  });

  it("clones a slow pack over HTTP while reporting progress", async () => {
    const slow = process.env.ZEROS_TEST_LONG_CLONE === "1";
    // A command wrapper may buffer or discard Git's progress on success.
    const gitCore = (await execFileAsync("git", ["--exec-path"])).stdout.trim();
    if (slow) await writeFile(path.join(repo, "large-file"), randomBytes(2 * 1024 * 1024));
    else for (let i = 0; i < 150; i++) await writeFile(path.join(repo, String(i)), randomBytes(8192));
    await execFileAsync("git", ["add", "."], { cwd: repo });
    await execFileAsync("git", ["commit", "-qm", "pack"], { cwd: repo });
    await execFileAsync("git", ["clone", "--bare", repo, path.join(dir, "remote.git")]);
    const server = createServer((req, res) => {
      void serveGitHttpBackend({ req, res, projectRoot: dir, delay: slow ? 1000 : 3 });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing server");
    const send = vi.fn();
    const start = Date.now();
    const previousPath = process.env.PATH;
    try {
      process.env.PATH = [gitCore, previousPath].join(path.delimiter);
      const result = await cloneRepo({
        url: `http://127.0.0.1:${address.port}/remote.git`, parentFolder: dir,
      }, new CloneProgress(send));
      expect(await readFile(path.join(result.repoRoot, "a.txt"), "utf8")).toBe("a\n");
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ stage: "receiving", percent: 100 }));
      if (slow) {
        expect(Date.now() - start).toBeGreaterThan(120_000);
        expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ quiet: expect.any(Number) }));
        expect(await readFile(path.join(result.repoRoot, "large-file"))).toEqual(await readFile(path.join(repo, "large-file")));
      }
    } finally {
      process.env.PATH = previousPath;
      server.close();
    }
  }, process.env.ZEROS_TEST_LONG_CLONE === "1" ? 180_000 : 15_000);

  it("retries then surfaces a bounded GIT_COMMAND_FAILED when index.lock is held", async () => {
    // A held (here, stale) index.lock makes git refuse to write the index —
    // the same failure a concurrent agent's git op would produce.
    await writeFile(path.join(repo, ".git", "index.lock"), "");
    await writeFile(path.join(repo, "b.txt"), "b\n");

    const start = Date.now();
    await expect(runGit(repo, ["add", "b.txt"])).rejects.toMatchObject({
      code: "GIT_COMMAND_FAILED",
    });
    // It retried (so spent at least one backoff window) but still RETURNED —
    // i.e. the retry is bounded and never hangs.
    expect(Date.now() - start).toBeGreaterThanOrEqual(60);
  });

  it("succeeds normally when there is no lock (retry path is a no-op)", async () => {
    await writeFile(path.join(repo, "c.txt"), "c\n");
    const res = await runGit(repo, ["add", "c.txt"]);
    expect(res.stdout).toBe("");
  });

  it("keeps explicit and legacy Local status reads from rewriting the shared index", async () => {
    const indexPath = path.join(repo, ".git", "index");
    const before = await readFile(indexPath);
    const future = new Date(Date.now() + 10_000);
    await utimes(path.join(repo, "a.txt"), future, future);

    await runGit(repo, ["status", "--short"], { readOnly: true });

    expect(await readFile(indexPath)).toEqual(before);
    await runGit(repo, ["status", "--short"]);
    expect(await readFile(indexPath)).toEqual(before);
    // Prove native Git would refresh this fixture without the engine's
    // observation boundary; otherwise the equality above would be vacuous.
    await execFileAsync("git", ["status", "--short"], { cwd: repo, env: { ...process.env, GIT_OPTIONAL_LOCKS: "1" } });
    expect(await readFile(indexPath)).not.toEqual(before);
  });

  it("never executes a repository hook with engine authority", async () => {
    const sentinel = path.join(dir, "pre-commit-ran");
    const hook = path.join(repo, ".git", "hooks", "pre-commit");
    await writeFile(hook, `#!/bin/sh\nprintf ran > '${sentinel}'\n`, "utf8");
    await chmod(hook, 0o700);
    await writeFile(path.join(repo, "hook.txt"), "safe\n");

    await runGit(repo, ["add", "hook.txt"]);
    await runGit(repo, ["commit", "-m", "engine commit"]);

    await expect(stat(sentinel)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a command-line alias before repository bytes can run", async () => {
    const sentinel = path.join(dir, "alias-ran");
    const executable = path.join(dir, "alias-command");
    await writeFile(
      executable,
      `#!/bin/sh\nprintf ran > '${sentinel}'\n`,
      "utf8",
    );
    await chmod(executable, 0o700);

    await expect(
      runGit(repo, ["-c", `alias.pwn=!${executable}`, "pwn"]),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(stat(sentinel)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("stages bytes without running a configured clean filter", async () => {
    const sentinel = path.join(dir, "filter-ran");
    const executable = path.join(dir, "clean-filter");
    await writeFile(
      executable,
      `#!/bin/sh\nprintf ran > '${sentinel}'\ncat\n`,
      "utf8",
    );
    await chmod(executable, 0o700);
    await execFileAsync(
      "git",
      ["config", "filter.zeros-engine.clean", executable],
      { cwd: repo },
    );
    await execFileAsync(
      "git",
      ["config", "filter.zeros-engine.required", "true"],
      { cwd: repo },
    );
    await writeFile(
      path.join(repo, ".gitattributes"),
      "*.asset filter=zeros-engine\n",
    );
    await writeFile(path.join(repo, "safe.asset"), "original bytes\n");

    await runGit(repo, ["add", ".gitattributes", "safe.asset"]);

    await expect(stat(sentinel)).rejects.toMatchObject({ code: "ENOENT" });
    const staged = await runGit(repo, ["show", ":safe.asset"]);
    expect(staged.stdout).toBe("original bytes\n");
  });

  it("strips an external diff program from the inherited and caller env", async () => {
    const sentinel = path.join(dir, "external-diff-ran");
    const executable = path.join(dir, "external-diff");
    await writeFile(
      executable,
      `#!/bin/sh\nprintf ran > '${sentinel}'\n`,
      "utf8",
    );
    await chmod(executable, 0o700);
    await writeFile(path.join(repo, "a.txt"), "changed\n");
    process.env.GIT_EXTERNAL_DIFF = executable;
    try {
      const result = await runGit(repo, ["diff", "--", "a.txt"], {
        env: { GIT_EXTERNAL_DIFF: executable },
      });
      expect(result.stdout).toContain("-a");
      expect(result.stdout).toContain("+changed");
    } finally {
      delete process.env.GIT_EXTERNAL_DIFF;
    }
    await expect(stat(sentinel)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not invoke an unknown remote helper from PATH", async () => {
    const sentinel = path.join(dir, "remote-helper-ran");
    const bin = path.join(dir, "bin");
    const executable = path.join(bin, "git-remote-pwn");
    await mkdir(bin, { recursive: true });
    await writeFile(
      executable,
      `#!/bin/sh\nprintf ran > '${sentinel}'\nexit 1\n`,
      "utf8",
    );
    await chmod(executable, 0o700);

    await expect(
      runGit(repo, ["ls-remote", "pwn::payload"], {
        env: { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` },
      }),
    ).rejects.toMatchObject({ code: "GIT_COMMAND_FAILED" });
    await expect(stat(sentinel)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not invoke a configured fsmonitor hook", async () => {
    const sentinel = path.join(dir, "fsmonitor-ran");
    const executable = path.join(dir, "fsmonitor");
    await writeFile(
      executable,
      `#!/bin/sh\nprintf ran > '${sentinel}'\n`,
      "utf8",
    );
    await chmod(executable, 0o700);
    // Warm the policy cache before changing the canonical config. The second
    // call must fingerprint-invalidate it rather than trusting stale keys.
    await runGit(repo, ["status", "--short"]);
    await execFileAsync("git", ["config", "core.fsmonitor", executable], {
      cwd: repo,
    });

    await runGit(repo, ["status", "--short"]);

    await expect(stat(sentinel)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not invoke a configured merge driver", async () => {
    const sentinel = path.join(dir, "merge-driver-ran");
    const executable = path.join(dir, "merge-driver");
    await writeFile(
      executable,
      `#!/bin/sh\nprintf ran > '${sentinel}'\nexit 1\n`,
      "utf8",
    );
    await chmod(executable, 0o700);
    await execFileAsync(
      "git",
      ["config", "merge.zeros-engine.driver", `${executable} %O %A %B`],
      { cwd: repo },
    );
    await writeFile(
      path.join(repo, ".gitattributes"),
      "merge.txt merge=zeros-engine\n",
    );
    await writeFile(path.join(repo, "merge.txt"), "base\n");
    await execFileAsync("git", ["add", ".gitattributes", "merge.txt"], {
      cwd: repo,
    });
    await execFileAsync("git", ["commit", "-q", "-m", "merge base"], {
      cwd: repo,
    });
    await execFileAsync("git", ["checkout", "-q", "-b", "feature"], {
      cwd: repo,
    });
    await writeFile(path.join(repo, "merge.txt"), "feature\n");
    await execFileAsync("git", ["commit", "-qam", "feature"], { cwd: repo });
    await execFileAsync("git", ["checkout", "-q", "main"], { cwd: repo });
    await writeFile(path.join(repo, "merge.txt"), "main\n");
    await execFileAsync("git", ["commit", "-qam", "main"], { cwd: repo });

    const result = await runGit(repo, ["merge", "feature"], {
      treatAsExpected: ["conflict"],
    });

    expect(result.expectedError).toBe("conflict");
    await expect(stat(sentinel)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not invoke configured signing programs", async () => {
    const sentinel = path.join(dir, "gpg-ran");
    const executable = path.join(dir, "fake-gpg");
    await writeFile(
      executable,
      `#!/bin/sh\nprintf ran > '${sentinel}'\nexit 1\n`,
      "utf8",
    );
    await chmod(executable, 0o700);
    await execFileAsync("git", ["config", "commit.gpgSign", "true"], {
      cwd: repo,
    });
    await execFileAsync("git", ["config", "gpg.program", executable], {
      cwd: repo,
    });
    await writeFile(path.join(repo, "unsigned.txt"), "safe\n");

    await runGit(repo, ["add", "unsigned.txt"]);
    await runGit(repo, ["commit", "-m", "unsigned engine commit"]);

    await expect(stat(sentinel)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a config include that resolves into code territory", async () => {
    const sentinel = path.join(dir, "included-config-ran");
    // Spell the include through another physical path. macOS does this for
    // every temporary directory (`/var` resolves to `/private/var`), but an
    // explicit alias keeps the regression reproducible on Linux too.
    const repoAlias = path.join(dir, "repo-alias");
    await symlink(repo, repoAlias, "dir");
    const executable = path.join(repoAlias, "included-fsmonitor");
    const includedConfig = path.join(repoAlias, "agent-writable.config");
    await writeFile(
      executable,
      `#!/bin/sh\nprintf ran > '${sentinel}'\n`,
      "utf8",
    );
    await chmod(executable, 0o700);
    await writeFile(
      includedConfig,
      `[core]\n\tfsmonitor = ${executable}\n`,
      "utf8",
    );
    await runGit(repo, ["status", "--short"]);
    await execFileAsync("git", ["config", "include.path", includedConfig], {
      cwd: repo,
    });

    await expect(runGit(repo, ["status", "--short"])).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    await expect(stat(sentinel)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a custom upload-pack before it can run", async () => {
    const sentinel = path.join(dir, "upload-pack-ran");
    const executable = path.join(dir, "upload-pack");
    await writeFile(
      executable,
      `#!/bin/sh\nprintf ran > '${sentinel}'\nexit 1\n`,
      "utf8",
    );
    await chmod(executable, 0o700);

    await expect(
      runGit(repo, ["fetch", `--upload-pack=${executable}`, repo]),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(stat(sentinel)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("authenticates a real HTTP git push through the broker and resets stale helpers", async () => {
    const remoteRoot = path.join(dir, "http-root");
    const bareRemote = path.join(remoteRoot, "remote.git");
    await mkdir(remoteRoot, { recursive: true });
    await execFileAsync("git", ["init", "-q", "--bare", bareRemote]);
    await execFileAsync("git", [
      "--git-dir",
      bareRemote,
      "config",
      "http.receivepack",
      "true",
    ]);

    const server = await startAuthenticatedGitServer({
      projectRoot: remoteRoot,
      password: "broker-secret",
    });
    const staleHelper = path.join(dir, "stale-helper");
    const staleHelperLog = path.join(dir, "stale-helper.log");
    await writeFile(
      staleHelper,
      `#!/bin/sh\nprintf 'called\\n' >> '${staleHelperLog}'\nprintf 'username=wrong\\npassword=wrong\\n'\n`,
    );
    await chmod(staleHelper, 0o700);
    await execFileAsync("git", ["config", "credential.helper", staleHelper], {
      cwd: repo,
    });
    await execFileAsync("git", ["remote", "add", "origin", server.url], {
      cwd: repo,
    });

    let credentialReads = 0;
    setGitCredentialSourceForTesting({
      supports({ protocol, host }) {
        return protocol === "http" && host === "127.0.0.1";
      },
      async getCredential() {
        credentialReads += 1;
        return {
          username: "x-access-token",
          password: "broker-secret",
        };
      },
    });

    try {
      await expect(
        runGit(repo, ["push", "-u", "origin", "main"], {
          timeoutMs: 10_000,
        }),
      ).resolves.toMatchObject({ stdout: expect.any(String) });
      expect(credentialReads).toBeGreaterThan(0);
      expect(server.observed).toContainEqual({
        username: "x-access-token",
        password: "broker-secret",
      });
      await expect(readFile(staleHelperLog, "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await server.close();
    }
  });

  it("authenticates a pull through the current branch's configured upstream", async () => {
    const remoteRoot = path.join(dir, "http-pull-root");
    const bareRemote = path.join(remoteRoot, "remote.git");
    await mkdir(remoteRoot, { recursive: true });
    await execFileAsync("git", ["init", "-q", "--bare", bareRemote]);
    await execFileAsync("git", [
      "--git-dir",
      bareRemote,
      "config",
      "http.receivepack",
      "true",
    ]);
    const server = await startAuthenticatedGitServer({
      projectRoot: remoteRoot,
      password: "pull-secret",
    });
    await execFileAsync("git", ["remote", "add", "origin", server.url], {
      cwd: repo,
    });

    let credentialReads = 0;
    setGitCredentialSourceForTesting({
      supports({ protocol, host }) {
        return protocol === "http" && host === "127.0.0.1";
      },
      async getCredential() {
        credentialReads += 1;
        return {
          username: "x-access-token",
          password: "pull-secret",
        };
      },
    });

    try {
      await runGit(repo, ["push", "-u", "origin", "main"], {
        timeoutMs: 10_000,
      });
      credentialReads = 0;
      server.observed.length = 0;

      await expect(
        runGit(repo, ["pull", "--ff-only"], { timeoutMs: 10_000 }),
      ).resolves.toMatchObject({ stdout: expect.any(String) });
      expect(credentialReads).toBeGreaterThan(0);
      expect(server.observed).toContainEqual({
        username: "x-access-token",
        password: "pull-secret",
      });

      // Git's short name of the branch is another one where a tag has the same.
      await execFileAsync("git", ["tag", "main"], { cwd: repo });
      credentialReads = 0;
      await runGit(repo, ["pull", "--ff-only"], { timeoutMs: 10_000 });
      expect(credentialReads).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  });

  it("brokers an admitted non-GitHub credential through the user's global helper", async () => {
    const remoteRoot = path.join(dir, "ambient-http-root");
    const bareRemote = path.join(remoteRoot, "remote.git");
    const hostHome = path.join(dir, "host-home");
    const helper = path.join(dir, "ambient-helper");
    const helperLog = path.join(dir, "ambient-helper.log");
    await Promise.all([
      mkdir(remoteRoot, { recursive: true }),
      mkdir(hostHome, { recursive: true }),
    ]);
    await execFileAsync("git", ["init", "-q", "--bare", bareRemote]);
    await execFileAsync("git", [
      "--git-dir",
      bareRemote,
      "config",
      "http.receivepack",
      "true",
    ]);
    await writeFile(
      helper,
      [
        "#!/bin/sh",
        `printf 'called\\n' >> '${helperLog}'`,
        '[ "${1:-}" = get ] || exit 0',
        "printf 'username=x-access-token\\npassword=ambient-secret\\n'",
        "",
      ].join("\n"),
    );
    await chmod(helper, 0o700);
    await writeFile(
      path.join(hostHome, ".gitconfig"),
      `[credential]\n\thelper = ${helper}\n`,
    );
    const server = await startAuthenticatedGitServer({
      projectRoot: remoteRoot,
      password: "ambient-secret",
    });
    await execFileAsync("git", ["remote", "add", "origin", server.url], {
      cwd: repo,
    });

    const previousHome = process.env.HOME;
    const previousXdg = process.env.XDG_CONFIG_HOME;
    process.env.HOME = hostHome;
    delete process.env.XDG_CONFIG_HOME;
    try {
      await expect(
        runGit(repo, ["push", "-u", "origin", "main"], {
          timeoutMs: 10_000,
        }),
      ).resolves.toMatchObject({ stdout: expect.any(String) });
      expect(server.observed).toContainEqual({
        username: "x-access-token",
        password: "ambient-secret",
      });
      expect((await readFile(helperLog, "utf8")).trim().split("\n")).toEqual([
        "called",
      ]);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousXdg;
      await server.close();
    }
  });

  it("uses the rewritten URL's credential helper when cloning", async () => {
    const remoteRoot = path.join(dir, "clone-rewrite-root");
    const bareRemote = path.join(remoteRoot, "remote.git");
    const hostHome = path.join(dir, "clone-rewrite-home");
    const helper = path.join(dir, "clone-rewrite-helper");
    await mkdir(remoteRoot, { recursive: true });
    await mkdir(hostHome, { recursive: true });
    await execFileAsync("git", ["clone", "--bare", repo, bareRemote]);

    const source = await startAuthenticatedGitServer({
      projectRoot: remoteRoot,
      password: "source-test-credential",
    });
    const proxy = await startAuthenticatedGitServer({
      projectRoot: remoteRoot,
      password: "proxy-test-credential",
    });
    const previousHome = process.env.HOME;
    const previousXdg = process.env.XDG_CONFIG_HOME;
    await writeFile(
      helper,
      [
        "#!/bin/sh",
        '[ "${1:-}" = get ] || exit 0',
        "printf 'username=x-access-token\\npassword=proxy-test-credential\\n'",
        "",
      ].join("\n"),
    );
    await chmod(helper, 0o700);
    process.env.HOME = hostHome;
    delete process.env.XDG_CONFIG_HOME;
    try {
      const config = path.join(hostHome, ".gitconfig");
      await writeFile(config, "");
      await execFileAsync("git", [
        "config",
        "--file",
        config,
        `url.${proxy.url}.insteadOf`,
        source.url,
      ]);
      await execFileAsync("git", [
        "config",
        "--file",
        config,
        "credential.helper",
        `!${helper}`,
      ]);
      setGitCredentialSourceForTesting({
        supports({ protocol, authority }) {
          return protocol === "http" && authority === new URL(source.url).host;
        },
        async getCredential() {
          return {
            username: "x-access-token",
            password: "source-test-credential",
          };
        },
      });

      const result = await cloneRepo({
        url: source.url,
        parentFolder: dir,
        directoryName: "clone-rewritten",
      });

      expect(result.defaultBranch).toBe("main");
      expect(source.observed).toHaveLength(0);
      expect(proxy.observed.length).toBeGreaterThan(0);
      expect(
        proxy.observed.every(
          ({ password }) => password === "proxy-test-credential",
        ),
      ).toBe(true);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousXdg;
      await Promise.all([source.close(), proxy.close()]);
    }
  });

  it("uses Git's first URL base when equal-length insteadOf matches tie", async () => {
    const remoteRoot = path.join(dir, "clone-rewrite-tie-root");
    const bareRemote = path.join(remoteRoot, "remote.git");
    const hostHome = path.join(dir, "clone-rewrite-tie-home");
    await mkdir(remoteRoot, { recursive: true });
    await mkdir(hostHome, { recursive: true });
    await execFileAsync("git", ["clone", "--bare", repo, bareRemote]);

    const source = await startAuthenticatedGitServer({
      projectRoot: remoteRoot,
      password: "source-test-credential",
    });
    const firstTarget = await startAuthenticatedGitServer({
      projectRoot: remoteRoot,
      password: "first-target-credential",
    });
    const secondTarget = await startAuthenticatedGitServer({
      projectRoot: remoteRoot,
      password: "second-target-credential",
    });
    const previousHome = process.env.HOME;
    const previousXdg = process.env.XDG_CONFIG_HOME;
    process.env.HOME = hostHome;
    delete process.env.XDG_CONFIG_HOME;
    try {
      const sourcePrefix = `${new URL(source.url).origin}/`;
      const firstBase = `${new URL(firstTarget.url).origin}/`;
      const secondBase = `${new URL(secondTarget.url).origin}/`;
      await writeFile(
        path.join(hostHome, ".gitconfig"),
        [
          `[url "${firstBase}"]`,
          `  insteadOf = ${sourcePrefix}not-remote/`,
          `[url "${secondBase}"]`,
          `  insteadOf = ${sourcePrefix}`,
          `[url "${firstBase}"]`,
          `  insteadOf = ${sourcePrefix}`,
          "",
        ].join("\n"),
      );

      const credentialAuthorities: string[] = [];
      setGitCredentialSourceForTesting({
        supports({ protocol, authority }) {
          credentialAuthorities.push(authority);
          return (
            protocol === "http" && authority === new URL(firstTarget.url).host
          );
        },
        async getCredential() {
          return {
            username: "x-access-token",
            password: "first-target-credential",
          };
        },
      });

      const result = await cloneRepo({
        url: source.url,
        parentFolder: dir,
        directoryName: "clone-rewrite-tie",
      });

      expect(result.defaultBranch).toBe("main");
      expect(credentialAuthorities).toContain(new URL(firstTarget.url).host);
      expect(credentialAuthorities).not.toContain(
        new URL(secondTarget.url).host,
      );
      expect(source.observed).toHaveLength(0);
      expect(firstTarget.observed.length).toBeGreaterThan(0);
      expect(secondTarget.observed).toHaveLength(0);
      expect(
        firstTarget.observed.every(
          ({ password }) => password === "first-target-credential",
        ),
      ).toBe(true);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousXdg;
      await Promise.all([
        source.close(),
        firstTarget.close(),
        secondTarget.close(),
      ]);
    }
  });

  it("uses Git's empty insteadOf prefix when resolving clone credentials", async () => {
    const hostHome = path.join(dir, "clone-empty-prefix-home");
    await mkdir(hostHome, { recursive: true });
    const config = path.join(hostHome, ".gitconfig");
    await writeFile(config, "");
    await execFileAsync("git", [
      "config",
      "--file",
      config,
      "url.https://proxy.invalid/mapped/.insteadOf",
      "",
    ]);
    const authorities: string[] = [];
    setGitCredentialSourceForTesting({
      supports({ protocol, authority }) {
        authorities.push(authority);
        return protocol === "https" && authority === "proxy.invalid";
      },
      async getCredential() {
        return { username: "x-access-token", password: "test" };
      },
    });
    await withSystemConfigGitShim({
      directory: dir,
      home: hostHome,
      locale: "C",
      mode: "missing",
      interceptClone: true,
      run: async ({ cloneLocale }) => {
        await expect(
          cloneRepo({
            url: "https://source.invalid/repo.git",
            parentFolder: dir,
            directoryName: "clone-empty-prefix",
          }),
        ).rejects.toMatchObject({ code: "GIT_COMMAND_FAILED" });
        expect(authorities).toContain("proxy.invalid");
        expect(await readFile(cloneLocale, "utf8")).toBe("C");
      },
    });
  });

  it.each(["fr_FR.UTF-8", "de_DE.UTF-8"])(
    "pins missing-config diagnostics and clone progress to C under %s",
    async (locale) => {
      const root = path.join(dir, `locale-${locale}`);
      const home = path.join(dir, `locale-home-${locale}`);
      const bare = path.join(root, "remote.git");
      await mkdir(root, { recursive: true });
      await mkdir(home, { recursive: true });
      await execFileAsync("git", ["clone", "--bare", repo, bare]);
      const source = await startAuthenticatedGitServer({
        projectRoot: root,
        password: "source",
      });
      const proxy = await startAuthenticatedGitServer({
        projectRoot: root,
        password: "proxy",
      });
      try {
        const config = path.join(home, ".gitconfig");
        await writeFile(config, "");
        await execFileAsync("git", [
          "config",
          "--file",
          config,
          `url.${proxy.url}.insteadOf`,
          source.url,
        ]);
        setGitCredentialSourceForTesting({
          supports: ({ authority }) => authority === new URL(proxy.url).host,
          async getCredential() {
            return { username: "x-access-token", password: "proxy" };
          },
        });
        await withSystemConfigGitShim({
          directory: dir,
          home,
          locale,
          mode: "missing",
          run: async ({ configLocale, cloneLocale }) => {
            expect(
              await cloneRepo({
                url: source.url,
                parentFolder: dir,
                directoryName: `clone-${locale}`,
              }),
            ).toMatchObject({ defaultBranch: "main" });
            expect(await readFile(configLocale, "utf8")).toBe("C");
            expect(await readFile(cloneLocale, "utf8")).toBe("C");
          },
        });
      } finally {
        await Promise.all([source.close(), proxy.close()]);
      }
    },
  );

  it.each([
    ["malformed", "invalid_configuration"],
    ["denied", "permission_denied"],
  ] as const)("keeps %s config errors fail-closed", async (mode, reason) => {
    const home = path.join(dir, `config-error-${mode}`);
    await mkdir(home, { recursive: true });
    await writeFile(path.join(home, ".gitconfig"), "");
    await withSystemConfigGitShim({
      directory: dir,
      home,
      locale: "fr_FR.UTF-8",
      mode,
      run: async ({ configLocale }) => {
        await expect(
          cloneRepo({
            url: "https://source.invalid/repo.git",
            parentFolder: dir,
            directoryName: `clone-${mode}`,
          }),
        ).rejects.toMatchObject({
          code: "GIT_COMMAND_FAILED",
          context: { reason },
        });
        expect(await readFile(configLocale, "utf8")).toBe("C");
      },
    });
  });

  it("keeps the broker credential path when no clone URL rewrite matches", async () => {
    const remoteRoot = path.join(dir, "clone-direct-root");
    const bareRemote = path.join(remoteRoot, "remote.git");
    const hostHome = path.join(dir, "clone-direct-home");
    await mkdir(remoteRoot, { recursive: true });
    await mkdir(hostHome, { recursive: true });
    await execFileAsync("git", ["clone", "--bare", repo, bareRemote]);
    const source = await startAuthenticatedGitServer({
      projectRoot: remoteRoot,
      password: "source-test-credential",
    });
    const previousHome = process.env.HOME;
    const previousXdg = process.env.XDG_CONFIG_HOME;
    process.env.HOME = hostHome;
    delete process.env.XDG_CONFIG_HOME;
    setGitCredentialSourceForTesting({
      supports({ protocol, authority }) {
        return protocol === "http" && authority === new URL(source.url).host;
      },
      async getCredential() {
        return {
          username: "x-access-token",
          password: "source-test-credential",
        };
      },
    });
    try {
      const result = await cloneRepo({
        url: source.url,
        parentFolder: dir,
        directoryName: "clone-direct",
      });

      expect(result.defaultBranch).toBe("main");
      expect(source.observed.length).toBeGreaterThan(0);
      expect(
        source.observed.every(
          ({ password }) => password === "source-test-credential",
        ),
      ).toBe(true);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousXdg;
      await source.close();
    }
  });

  it("does not send the source credential to an unauthenticated rewrite target", async () => {
    const remoteRoot = path.join(dir, "clone-rewrite-error-root");
    const bareRemote = path.join(remoteRoot, "remote.git");
    const hostHome = path.join(dir, "clone-rewrite-error-home");
    await mkdir(remoteRoot, { recursive: true });
    await mkdir(hostHome, { recursive: true });
    await execFileAsync("git", ["clone", "--bare", repo, bareRemote]);
    const source = await startAuthenticatedGitServer({
      projectRoot: remoteRoot,
      password: "source-test-credential",
    });
    const rewritten = await startAuthenticatedGitServer({
      projectRoot: remoteRoot,
      password: "proxy-test-credential",
    });
    const previousHome = process.env.HOME;
    const previousXdg = process.env.XDG_CONFIG_HOME;
    process.env.HOME = hostHome;
    delete process.env.XDG_CONFIG_HOME;
    try {
      const config = path.join(hostHome, ".gitconfig");
      await writeFile(config, "");
      await execFileAsync("git", [
        "config",
        "--file",
        config,
        `url.${rewritten.url}.insteadOf`,
        source.url,
      ]);
      setGitCredentialSourceForTesting({
        supports({ protocol, authority }) {
          return protocol === "http" && authority === new URL(source.url).host;
        },
        async getCredential() {
          return {
            username: "x-access-token",
            password: "source-test-credential",
          };
        },
      });

      await expect(
        cloneRepo({
          url: source.url,
          parentFolder: dir,
          directoryName: "clone-rewrite-error",
        }),
      ).rejects.toMatchObject({ code: "NOT_AUTHENTICATED" });
      expect(rewritten.observed).toHaveLength(0);
      expect(source.observed).toHaveLength(0);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousXdg;
      await Promise.all([source.close(), rewritten.close()]);
    }
  });

  it("uses the global include scope that git clone actually applies", async () => {
    const remoteRoot = path.join(dir, "clone-local-rewrite-root");
    const bareRemote = path.join(remoteRoot, "remote.git");
    const caseRemote = path.join(remoteRoot, "Case", "remote.git");
    const hostHome = path.join(dir, "clone-local-rewrite-home");
    await mkdir(path.dirname(caseRemote), { recursive: true });
    await mkdir(hostHome, { recursive: true });
    await execFileAsync("git", ["clone", "--bare", repo, bareRemote]);
    await execFileAsync("git", ["clone", "--bare", repo, caseRemote]);

    const source = await startAuthenticatedGitServer({
      projectRoot: remoteRoot,
      password: "source-test-credential",
    });
    const proxy = await startAuthenticatedGitServer({
      projectRoot: remoteRoot,
      password: "proxy-test-credential",
    });
    const losingRewrite = await startAuthenticatedGitServer({
      projectRoot: remoteRoot,
      password: "losing-test-credential",
    });
    const previousHome = process.env.HOME;
    const previousXdg = process.env.XDG_CONFIG_HOME;
    process.env.HOME = hostHome;
    delete process.env.XDG_CONFIG_HOME;
    try {
      const includedConfig = path.join(hostHome, "clone-url-rewrites.conf");
      const globalConfig = path.join(hostHome, ".gitconfig");
      await writeFile(includedConfig, "");
      const shortPrefix = source.url.slice(0, source.url.lastIndexOf("/") + 1);
      const casePreservingBase = proxy.url.replace("/remote.git", "/Case/");
      await execFileAsync("git", [
        "config",
        "--file",
        includedConfig,
        `url.${casePreservingBase}.insteadOf`,
        shortPrefix,
      ]);
      await writeFile(
        globalConfig,
        `[include]\n\tpath = clone-url-rewrites.conf\n`,
      );
      await execFileAsync(
        "git",
        ["config", "--local", `url.${losingRewrite.url}.insteadOf`, source.url],
        { cwd: repo },
      );
      setGitCredentialSourceForTesting({
        supports({ protocol, authority }) {
          return protocol === "http" && authority === new URL(proxy.url).host;
        },
        async getCredential() {
          return {
            username: "x-access-token",
            password: "proxy-test-credential",
          };
        },
      });

      const result = await cloneRepo({
        url: source.url,
        parentFolder: repo,
        directoryName: "clone-local-rewrite",
      });

      expect(result.defaultBranch).toBe("main");
      expect(source.requests).toHaveLength(0);
      expect(losingRewrite.requests).toHaveLength(0);
      expect(proxy.observed.length).toBeGreaterThan(0);
      expect(
        proxy.requests.some((request) => request.startsWith("/Case/")),
      ).toBe(true);
      expect(
        proxy.observed.every(
          ({ password }) => password === "proxy-test-credential",
        ),
      ).toBe(true);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousXdg;
      await Promise.all([source.close(), proxy.close(), losingRewrite.close()]);
    }
  });

  it("rejects embedded credentials before and after clone URL rewriting", async () => {
    const remoteRoot = path.join(dir, "clone-embedded-credential-root");
    const bareRemote = path.join(remoteRoot, "remote.git");
    const hostHome = path.join(dir, "clone-embedded-credential-home");
    await mkdir(remoteRoot, { recursive: true });
    await mkdir(hostHome, { recursive: true });
    await execFileAsync("git", ["clone", "--bare", repo, bareRemote]);
    const source = await startAuthenticatedGitServer({
      projectRoot: remoteRoot,
      password: "source-test-credential",
    });
    const rewritten = await startAuthenticatedGitServer({
      projectRoot: remoteRoot,
      password: "proxy-test-credential",
    });
    const previousHome = process.env.HOME;
    const previousXdg = process.env.XDG_CONFIG_HOME;
    process.env.HOME = hostHome;
    delete process.env.XDG_CONFIG_HOME;
    let credentialChecks = 0;
    setGitCredentialSourceForTesting({
      supports() {
        credentialChecks += 1;
        return true;
      },
      async getCredential() {
        credentialChecks += 1;
        return {
          username: "x-access-token",
          password: "source-test-credential",
        };
      },
    });
    try {
      const config = path.join(hostHome, ".gitconfig");
      const embeddedSource = source.url.replace(
        "http://",
        "http://test-user:placeholder@",
      );
      await writeFile(config, "");
      await execFileAsync("git", [
        "config",
        "--file",
        config,
        `url.${rewritten.url}.insteadOf`,
        embeddedSource,
      ]);
      await expect(
        cloneRepo({
          url: embeddedSource,
          parentFolder: dir,
          directoryName: "clone-embedded-source-credential",
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });

      const embeddedRewrite = rewritten.url.replace(
        "http://",
        "http://test-user:placeholder@",
      );
      await writeFile(config, "");
      await execFileAsync("git", [
        "config",
        "--file",
        config,
        `url.${embeddedRewrite}.insteadOf`,
        source.url,
      ]);
      await expect(
        cloneRepo({
          url: source.url,
          parentFolder: dir,
          directoryName: "clone-embedded-rewrite-credential",
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });

      expect(credentialChecks).toBe(0);
      expect(source.requests).toHaveLength(0);
      expect(rewritten.requests).toHaveLength(0);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousXdg;
      await Promise.all([source.close(), rewritten.close()]);
    }
  });

  it("scopes and revokes an ambient credential capability exactly", async () => {
    const hostHome = path.join(dir, "ambient-capability-home");
    const helper = path.join(dir, "ambient-capability-helper");
    await mkdir(hostHome, { recursive: true });
    await writeFile(
      helper,
      [
        "#!/bin/sh",
        '[ "${1:-}" = get ] || exit 0',
        "printf 'username=ambient-user\\npassword=ambient-capability-secret\\n'",
        "",
      ].join("\n"),
    );
    await chmod(helper, 0o700);
    await writeFile(
      path.join(hostHome, ".gitconfig"),
      `[credential]\n\thelper = ${helper}\n`,
    );
    const { stdout: gitBinaryOutput } = await execFileAsync("which", ["git"]);
    const invocation = await prepareGitCredentialInvocation(
      {
        contextId: "workspace:ambient-capability",
        protocol: "https",
        host: "example.com",
        authority: "example.com",
        username: "ambient-user",
        path: "owner/repo.git",
      },
      {
        ambient: {
          gitBinary: gitBinaryOutput.trim(),
          home: hostHome,
        },
      },
    );
    expect(invocation).not.toBeNull();
    expect(Object.values(invocation!.env)).not.toContain(
      "ambient-capability-secret",
    );
    const askpass = invocation!.env.GIT_ASKPASS;
    const exactEnv = { ...process.env, ...invocation!.env };
    const exact = await runFile(
      askpass,
      ["Password for 'https://ambient-user@example.com': "],
      { env: exactEnv },
    );
    expect(exact.stdout.trim()).toBe("ambient-capability-secret");

    const mismatchedEnvironments: Array<Record<string, string | undefined>> = [
      { ...exactEnv, ZEROS_GIT_AUTH_HOST: "example.org" },
      { ...exactEnv, ZEROS_GIT_AUTH_PATH: "other/repo.git" },
      { ...exactEnv, ZEROS_GIT_AUTH_CONTEXT: "workspace:other" },
    ];
    for (const env of mismatchedEnvironments) {
      const promptHost = env.ZEROS_GIT_AUTH_HOST ?? "example.com";
      await expect(
        runFile(
          askpass,
          [`Password for 'https://ambient-user@${promptHost}': `],
          { env },
        ),
      ).rejects.toSatisfy(
        (error: unknown) =>
          !JSON.stringify(error).includes("ambient-capability-secret"),
      );
    }

    invocation!.release?.();
    await expect(
      runFile(askpass, ["Password for 'https://ambient-user@example.com': "], {
        env: exactEnv,
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        !JSON.stringify(error).includes("ambient-capability-secret"),
    );
  });

  it("uses the fixed SSH transport while ignoring repository SSH commands", async () => {
    const remoteRoot = path.join(dir, "ssh-root");
    const bareRemote = path.join(remoteRoot, "remote.git");
    const fakeSsh = path.join(dir, "fake-ssh");
    const maliciousSsh = path.join(dir, "malicious-ssh");
    const maliciousLog = path.join(dir, "malicious-ssh.log");
    await mkdir(remoteRoot, { recursive: true });
    await execFileAsync("git", ["init", "-q", "--bare", bareRemote]);
    await writeFile(
      fakeSsh,
      [
        "#!/bin/sh",
        'if [ "$1" = -G ]; then exit 0; fi',
        "command=",
        'for value in "$@"; do command="$value"; done',
        'case "$command" in',
        "  'git-upload-pack '*|'git-receive-pack '*) exec /bin/sh -c \"$command\" ;;",
        "  *) exit 1 ;;",
        "esac",
        "",
      ].join("\n"),
    );
    await writeFile(
      maliciousSsh,
      `#!/bin/sh\nprintf ran > '${maliciousLog}'\nexit 1\n`,
    );
    await Promise.all([chmod(fakeSsh, 0o700), chmod(maliciousSsh, 0o700)]);
    await execFileAsync(
      "git",
      ["remote", "add", "origin", `ssh://example.invalid${bareRemote}`],
      { cwd: repo },
    );
    await execFileAsync("git", ["config", "core.sshCommand", maliciousSsh], {
      cwd: repo,
    });
    process.env.ZEROS_TEST_GIT_SSH_COMMAND = fakeSsh;

    await expect(
      runGit(repo, ["push", "origin", "main"], { timeoutMs: 10_000 }),
    ).resolves.toMatchObject({ stdout: expect.any(String) });

    await expect(stat(maliciousLog)).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      (
        await execFileAsync("git", [
          "--git-dir",
          bareRemote,
          "rev-parse",
          "refs/heads/main",
        ])
      ).stdout.trim(),
    ).toBe(
      (
        await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repo })
      ).stdout.trim(),
    );
  });

  it("refuses an embedded remote credential when the broker owns that host", async () => {
    const remoteRoot = path.join(dir, "http-embedded-root");
    const bareRemote = path.join(remoteRoot, "remote.git");
    await mkdir(remoteRoot, { recursive: true });
    await execFileAsync("git", ["init", "-q", "--bare", bareRemote]);
    await execFileAsync("git", [
      "--git-dir",
      bareRemote,
      "config",
      "http.receivepack",
      "true",
    ]);
    const server = await startAuthenticatedGitServer({
      projectRoot: remoteRoot,
      password: "broker-secret",
    });
    const embeddedUrl = server.url.replace(
      "http://",
      "http://legacy-user:embedded-secret@",
    );
    await execFileAsync("git", ["remote", "add", "origin", embeddedUrl], {
      cwd: repo,
    });
    setGitCredentialSourceForTesting({
      supports({ protocol, host }) {
        return protocol === "http" && host === "127.0.0.1";
      },
      async getCredential() {
        return {
          username: "x-access-token",
          password: "broker-secret",
        };
      },
    });

    try {
      await expect(
        runGit(repo, ["push", "-u", "origin", "main"], {
          timeoutMs: 10_000,
        }),
      ).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        message: expect.stringMatching(/embedded password/i),
      });
      expect(server.observed).toEqual([]);

      // A username with NO password is not a bypass — it is the common legacy
      // remote form, and git simply asks the broker for the password. Refusing
      // it made push/fetch/ls-remote/Create PR all fail on those repos.
      await execFileAsync(
        "git",
        [
          "remote",
          "set-url",
          "origin",
          server.url.replace("http://", "http://legacy-user@"),
        ],
        { cwd: repo },
      );
      await runGit(repo, ["push", "-u", "origin", "main"], {
        timeoutMs: 10_000,
      });
      // The broker answered the password prompt, so the push really reached the
      // server rather than being refused before it started.
      expect(server.observed.length).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  });

  async function fakeGithubSsh(name: string, sshConfig: string, stderr: string) {
    const binary = path.join(dir, name);
    const log = path.join(dir, `${name}.log`);
    const config = path.join(dir, `${name}.config`);
    await writeFile(config, sshConfig);
    await writeFile(
      binary,
      [
        "#!/bin/sh",
        `for value in "$@"; do if [ "$value" = -G ]; then cat '${config}'; exit 0; fi; done`,
        `printf '%s\\n' "$*" >> '${log}'`,
        `printf '%s\\n' '${stderr}' >&2`,
        "exit 255",
        "",
      ].join("\n"),
    );
    await chmod(binary, 0o700);
    await writeFile(log, "");
    process.env.ZEROS_TEST_GIT_SSH_COMMAND = binary;
    return { log: () => readFile(log, "utf8") };
  }

  it("uses SSH keep-alives on clones with the built-in command", async () => {
    const ssh = await fakeGithubSsh("keepalive", "hostname github.com\n", "Timeout, server github.com not responding.");
    await expect(cloneRepo({ parentFolder: dir, url: "git@github.com:owner/remote.git" })).rejects.toMatchObject({ code: "CLONE_TIMEOUT" });
    expect(await ssh.log()).toContain("-o ServerAliveInterval=15 -o ServerAliveCountMax=4");
    expect(await ssh.log()).toContain("-o ConnectTimeout=30");
  });

  it.each(["none", "75"])("respects ConnectTimeout %s on the actual SSH clone host", async timeout => {
    const ssh = await fakeGithubSsh("greeting", `hostname mirror.example\nconnecttimeout ${timeout}\n`, "Connection timed out during banner exchange");
    await expect(cloneRepo({ parentFolder: dir, url: "git@mirror.example:owner/remote.git" }))
      .rejects.toMatchObject({ code: "NETWORK_ERROR" });
    const args = await ssh.log();
    expect(args).toContain("ServerAliveInterval=15");
    if (timeout === "none") expect(args).toContain("ConnectTimeout=30");
    else expect(args).not.toContain("ConnectTimeout=");
  });

  it("does not add keep-alives for an account with its own SSH command", async () => {
    const ssh = await fakeGithubSsh("custom", "hostname github.com\n", "Connection refused");
    vi.stubEnv("HOME", dir);
    try {
      await writeFile(path.join(dir, ".gitconfig"), "[core]\n  sshCommand = ssh -F user-config\n");
      await expect(cloneRepo({ parentFolder: dir, url: "git@github.com:owner/remote.git" })).rejects.toThrow();
      expect(await ssh.log()).not.toMatch(/ServerAlive|ConnectTimeout/);
    } finally { vi.unstubAllEnvs(); }
  });

  const offerOf = (error: unknown) =>
    (error as { context?: Record<string, unknown> }).context?.githubHttpsOffer;

  it("offers HTTPS when GitHub SSH is blocked and pushes over HTTPS without changing Git config", async () => {
    const remoteRoot = path.join(dir, "github-https-root");
    const bareRemote = path.join(remoteRoot, "owner", "remote.git");
    await mkdir(path.dirname(bareRemote), { recursive: true });
    await execFileAsync("git", ["init", "-q", "--bare", bareRemote]);
    await execFileAsync("git", ["--git-dir", bareRemote, "config", "http.receivepack", "true"]);
    const ssh = await fakeGithubSsh(
      "blocked-ssh",
      "hostname github.com\nconnecttimeout none\n",
      "ssh: connect to host github.com port 22: Connection timed out",
    );
    await execFileAsync("git", ["remote", "add", "origin", "git@github.com:owner/remote.git"], { cwd: repo });
    let password = "broker-secret";
    const server = await startAuthenticatedGitServer({ projectRoot: remoteRoot, password: "broker-secret" });
    setGithubHttpsBaseForTesting(server.url.replace(/remote\.git$/, ""));
    setGithubHttpsStorePathForTesting(path.join(dir, "github-https.json"));
    setGitCredentialSourceForTesting({
      supports: ({ protocol, host }) => protocol === "http" && host === "127.0.0.1",
      getCredential: async () => ({ username: "x-access-token", password }),
    });
    const configPath = path.join(repo, ".git", "config");
    const configBefore = await readFile(configPath, "utf8");
    const internal = { timeoutMs: 10_000, mapErrorCode: classifyGitTransportError };
    const transport = { ...internal, offerGithubHttps: true };
    try {
      // Internal probes never create offers nobody answers.
      expect(offerOf(await runGit(repo, ["push", "origin", "main"], internal).catch((error: unknown) => error)))
        .toBeUndefined();
      const blocked = await runGit(repo, ["push", "origin", "main"], transport).catch((error: unknown) => error);
      expect(blocked).toMatchObject({
        code: "NETWORK_ERROR",
        context: { githubHttpsOffer: expect.any(String) },
      });
      expect(await ssh.log()).toMatch(/-o ConnectTimeout=20/);
      expect(server.observed).toEqual([]);

      answerGithubHttpsOffer(offerOf(blocked) as string, "https", repo);
      const sshCalls = (await ssh.log()).length;
      await runGit(repo, ["push", "origin", "main"], transport);
      expect(server.observed.length).toBeGreaterThan(0);
      expect((await ssh.log()).length).toBe(sshCalls);
      const { stdout: head } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repo });
      const { stdout: pushed } = await execFileAsync("git", ["--git-dir", bareRemote, "rev-parse", "refs/heads/main"]);
      expect(pushed.trim()).toBe(head.trim());
      expect(await readFile(configPath, "utf8")).toBe(configBefore);
      expect(await readFile(path.join(dir, "github-https.json"), "utf8")).not.toContain("broker-secret");

      // Another host's SSH push URL on the same remote still uses SSH.
      await execFileAsync("git", ["config", "remote.origin.pushurl", "git@gitlab.example:owner/remote.git"], { cwd: repo });
      await expect(runGit(repo, ["push", "origin", "main"], transport)).rejects.toMatchObject({ code: "NETWORK_ERROR" });
      expect(await ssh.log()).toMatch(/gitlab\.example/);
      await execFileAsync("git", ["config", "--unset", "remote.origin.pushurl"], { cwd: repo });

      // A repository the sign-in cannot reach (a deploy-key-only one) shows the
      // normal error, goes back to SSH, and is not offered HTTPS again.
      password = "rejected";
      await expect(runGit(repo, ["fetch", "origin"], transport)).rejects.toMatchObject({ code: "NOT_AUTHENTICATED" });
      const beforeSsh = (await ssh.log()).length;
      const again = await runGit(repo, ["fetch", "origin"], transport).catch((error: unknown) => error);
      expect(again).toMatchObject({ code: "NETWORK_ERROR" });
      expect(offerOf(again)).toBeUndefined();
      expect((await ssh.log()).length).toBeGreaterThan(beforeSsh);
      expect(await readFile(configPath, "utf8")).toBe(configBefore);
    } finally {
      setGithubHttpsBaseForTesting(null);
      setGithubHttpsStorePathForTesting(null);
      await server.close();
    }
  });

  it("leaves proxied GitHub SSH as configured and does not read its banner timeout as a block", async () => {
    setGithubHttpsStorePathForTesting(path.join(dir, "github-https.json"));
    setGitCredentialSourceForTesting({
      supports: ({ host }) => host === "github.com",
      getCredential: async () => ({ username: "x-access-token", password: "token" }),
    });
    await execFileAsync("git", ["remote", "add", "origin", "git@github.com:owner/remote.git"], { cwd: repo });
    const transport = { timeoutMs: 10_000, offerGithubHttps: true };
    try {
      for (const [name, config] of [
        ["proxy-command-ssh", "proxycommand cloudflared access ssh --hostname %h\n"],
        ["proxy-jump-ssh", "proxyjump bastion\n"],
      ]) {
        const ssh = await fakeGithubSsh(name, config, "Connection timed out during banner exchange");
        const failed = await runGit(repo, ["fetch", "origin"], transport).catch((error: unknown) => error);
        expect(offerOf(failed)).toBeUndefined();
        expect(await ssh.log()).not.toMatch(/ConnectTimeout/);
      }
      const own = await fakeGithubSsh("own-timeout-ssh", "connecttimeout 90\n",
        "ssh: connect to host github.com port 22: Connection timed out");
      const timedOut = await runGit(repo, ["fetch", "origin"], transport).catch((error: unknown) => error);
      expect(offerOf(timedOut)).toEqual(expect.any(String));
      expect(await own.log()).not.toMatch(/ConnectTimeout/);
    } finally {
      setGithubHttpsStorePathForTesting(null);
    }
  });

  it("offers no HTTPS fallback for other SSH hosts or SSH authentication failures", async () => {
    const failingSsh = path.join(dir, "failing-ssh");
    const stderrFile = path.join(dir, "failing-ssh.stderr");
    await writeFile(failingSsh, `#!/bin/sh\ncat '${stderrFile}' >&2\nexit 255\n`);
    await chmod(failingSsh, 0o700);
    process.env.ZEROS_TEST_GIT_SSH_COMMAND = failingSsh;
    setGithubHttpsStorePathForTesting(path.join(dir, "github-https.json"));
    setGitCredentialSourceForTesting({
      supports: ({ host }) => host === "github.com",
      getCredential: async () => ({ username: "x-access-token", password: "token" }),
    });
    const transport = { timeoutMs: 10_000, offerGithubHttps: true };
    try {
      await execFileAsync("git", ["remote", "add", "origin", "git@gitlab.com:owner/remote.git"], { cwd: repo });
      await writeFile(stderrFile, "ssh: connect to host gitlab.com port 22: Connection timed out\n");
      const otherHost = await runGit(repo, ["fetch", "origin"], transport).catch((error: unknown) => error);
      expect(otherHost).toMatchObject({ code: "GIT_COMMAND_FAILED" });
      expect(offerOf(otherHost)).toBeUndefined();

      await execFileAsync("git", ["remote", "set-url", "origin", "git@github.com:owner/remote.git"], { cwd: repo });
      await writeFile(stderrFile, "git@github.com: Permission denied (publickey).\n");
      const denied = await runGit(repo, ["fetch", "origin"], transport).catch((error: unknown) => error);
      expect(denied).toMatchObject({ code: "GIT_COMMAND_FAILED" });
      expect(offerOf(denied)).toBeUndefined();

      await writeFile(stderrFile, "ssh: connect to host github.com port 22: Connection refused\n");
      const refused = await runGit(repo, ["fetch", "origin"], transport).catch((error: unknown) => error);
      expect(offerOf(refused)).toEqual(expect.any(String));
    } finally {
      setGithubHttpsStorePathForTesting(null);
    }
  });

  it("refreshes one rejected broker credential and retries the git operation once", async () => {
    const remoteRoot = path.join(dir, "http-refresh-root");
    const bareRemote = path.join(remoteRoot, "remote.git");
    await mkdir(remoteRoot, { recursive: true });
    await execFileAsync("git", ["init", "-q", "--bare", bareRemote]);
    await execFileAsync("git", [
      "--git-dir",
      bareRemote,
      "config",
      "http.receivepack",
      "true",
    ]);
    const server = await startAuthenticatedGitServer({
      projectRoot: remoteRoot,
      password: "rotated-secret",
    });
    await execFileAsync("git", ["remote", "add", "origin", server.url], {
      cwd: repo,
    });

    let token = "rejected-secret";
    const refresh = vi.fn(async () => {
      token = "rotated-secret";
      return true;
    });
    setGitCredentialSourceForTesting({
      supports({ protocol, host }) {
        return protocol === "http" && host === "127.0.0.1";
      },
      async getCredential() {
        return {
          username: "x-access-token",
          password: token,
        };
      },
      async credentialFingerprint() {
        return token;
      },
      refreshAfterAuthenticationFailure: refresh,
    });

    try {
      await expect(
        runGit(repo, ["push", "-u", "origin", "main"], {
          timeoutMs: 10_000,
        }),
      ).resolves.toMatchObject({ stdout: expect.any(String) });
      expect(refresh).toHaveBeenCalledOnce();
      expect(refresh).toHaveBeenCalledWith(
        expect.objectContaining({
          protocol: "http",
          host: "127.0.0.1",
        }),
        "rejected-secret",
      );
      expect(server.observed).toContainEqual({
        username: "x-access-token",
        password: "rejected-secret",
      });
      expect(server.observed).toContainEqual({
        username: "x-access-token",
        password: "rotated-secret",
      });
    } finally {
      await server.close();
    }
  });

  it("authenticates Zeros' own Git through a grant and retries after a rejection when agents use their own login", async () => {
    const remoteRoot = path.join(dir, "http-own-login-root");
    const bareRemote = path.join(remoteRoot, "remote.git");
    await mkdir(remoteRoot, { recursive: true });
    await execFileAsync("git", ["init", "-q", "--bare", bareRemote]);
    await execFileAsync("git", ["--git-dir", bareRemote, "config", "http.receivepack", "true"]);
    const server = await startAuthenticatedGitServer({ projectRoot: remoteRoot, password: "rotated-secret" });
    await execFileAsync("git", ["remote", "add", "origin", server.url], { cwd: repo });

    let token = "rejected-secret";
    const refresh = vi.fn(async () => {
      token = "rotated-secret";
      return true;
    });
    setGitCredentialSourceForTesting({
      supports({ protocol, host }) {
        return protocol === "http" && host === "127.0.0.1";
      },
      async getCredential() {
        return { username: "x-access-token", password: token };
      },
      async credentialFingerprint() {
        return token;
      },
      refreshAfterAuthenticationFailure: refresh,
    });
    setAgentGitCredentials("own");

    try {
      await expect(
        runGit(repo, ["push", "-u", "origin", "main"], { timeoutMs: 10_000 }),
      ).resolves.toMatchObject({ stdout: expect.any(String) });
      expect(refresh).toHaveBeenCalledOnce();
      expect(server.observed).toContainEqual({ username: "x-access-token", password: "rejected-secret" });
      expect(server.observed).toContainEqual({ username: "x-access-token", password: "rotated-secret" });
    } finally {
      await server.close();
    }
  });

  it("finds the remote after network options that take separate values", async () => {
    const remoteRoot = path.join(dir, "http-options-root");
    const bareRemote = path.join(remoteRoot, "remote.git");
    await mkdir(remoteRoot, { recursive: true });
    await execFileAsync("git", ["init", "-q", "--bare", bareRemote]);
    await execFileAsync("git", ["push", bareRemote, "main:main"], {
      cwd: repo,
    });
    const server = await startAuthenticatedGitServer({
      projectRoot: remoteRoot,
      password: "option-secret",
    });
    const fetchRepo = path.join(dir, "fetch-repo");
    await mkdir(fetchRepo, { recursive: true });
    await execFileAsync("git", ["init", "-q", fetchRepo]);
    await execFileAsync("git", ["remote", "add", "origin", server.url], {
      cwd: fetchRepo,
    });
    setGitCredentialSourceForTesting({
      supports({ protocol, host }) {
        return protocol === "http" && host === "127.0.0.1";
      },
      async getCredential() {
        return {
          username: "x-access-token",
          password: "option-secret",
        };
      },
    });

    try {
      await expect(
        runGit(fetchRepo, ["fetch", "--depth", "1", "origin"], {
          timeoutMs: 10_000,
        }),
      ).resolves.toMatchObject({ stdout: expect.any(String) });
      await expect(
        execFileAsync(
          "git",
          ["rev-parse", "--verify", "refs/remotes/origin/main"],
          { cwd: fetchRepo },
        ),
      ).resolves.toBeDefined();
    } finally {
      await server.close();
    }
  });

  it("fails fast without a credential instead of prompting", async () => {
    const remoteRoot = path.join(dir, "http-empty-root");
    const bareRemote = path.join(remoteRoot, "remote.git");
    await mkdir(remoteRoot, { recursive: true });
    await execFileAsync("git", ["init", "-q", "--bare", bareRemote]);
    await execFileAsync("git", [
      "--git-dir",
      bareRemote,
      "config",
      "http.receivepack",
      "true",
    ]);
    const server = await startAuthenticatedGitServer({
      projectRoot: remoteRoot,
      password: "unused",
    });
    await execFileAsync("git", ["remote", "add", "origin", server.url], {
      cwd: repo,
    });
    setGitCredentialSourceForTesting({
      supports({ protocol, host }) {
        return protocol === "http" && host === "127.0.0.1";
      },
      async getCredential() {
        return null;
      },
    });

    const startedAt = Date.now();
    try {
      await expect(
        runGit(repo, ["push", "-u", "origin", "main"], {
          timeoutMs: 10_000,
        }),
      ).rejects.toMatchObject({
        code: "GIT_COMMAND_FAILED",
        context: {
          stderr: expect.stringMatching(
            /terminal prompts disabled|could not read Username|authentication failed/i,
          ),
        },
      });
      expect(Date.now() - startedAt).toBeLessThan(5_000);
    } finally {
      await server.close();
    }
  });
});

describe("runGit — constrained child environment", () => {
  let dir: string;
  let repo: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "zeros-gitenv-test-"));
    repo = path.join(dir, "repo");
    await mkdir(repo, { recursive: true });
    await execFileAsync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    await writeFile(path.join(repo, "tracked.txt"), "tracked\n");
  });

  afterEach(async () => {
    delete process.env.GIT_CONFIG_COUNT;
    delete process.env.GIT_CONFIG_KEY_0;
    delete process.env.GIT_CONFIG_VALUE_0;
    delete process.env.GIT_INDEX_FILE;
    try {
      await rm(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  it("keeps the narrow snapshot author/committer environment contract", async () => {
    await runGit(repo, ["add", "tracked.txt"]);
    const tree = (await runGit(repo, ["write-tree"])).stdout.trim();
    const commit = (
      await runGit(repo, ["commit-tree", tree, "-m", "snapshot"], {
        env: {
          GIT_AUTHOR_NAME: "Snapshot Author",
          GIT_AUTHOR_EMAIL: "author@zeros.invalid",
          GIT_COMMITTER_NAME: "Snapshot Committer",
          GIT_COMMITTER_EMAIL: "committer@zeros.invalid",
        },
      })
    ).stdout.trim();

    const object = await runGit(repo, ["cat-file", "-p", commit]);
    expect(object.stdout).toContain(
      "author Snapshot Author <author@zeros.invalid>",
    );
    expect(object.stdout).toContain(
      "committer Snapshot Committer <committer@zeros.invalid>",
    );
  });

  it("strips GIT_CONFIG_COUNT injection from process and caller env", async () => {
    const sentinel = path.join(dir, "config-env-ran");
    const fsmonitor = path.join(dir, "fsmonitor");
    await writeFile(
      fsmonitor,
      `#!/bin/sh\nprintf ran > '${sentinel}'\n`,
      "utf8",
    );
    await chmod(fsmonitor, 0o700);
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "core.fsmonitor";
    process.env.GIT_CONFIG_VALUE_0 = fsmonitor;

    await runGit(repo, ["status", "--short"], {
      env: {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.fsmonitor",
        GIT_CONFIG_VALUE_0: fsmonitor,
      },
    });

    await expect(stat(sentinel)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not inherit a process-level Git index redirect", async () => {
    const redirectedIndex = path.join(dir, "attacker-index");
    process.env.GIT_INDEX_FILE = redirectedIndex;

    await runGit(repo, ["add", "tracked.txt"]);

    await expect(stat(redirectedIndex)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(runGit(repo, ["show", ":tracked.txt"])).resolves.toMatchObject(
      {
        stdout: "tracked\n",
      },
    );
  });
});

describe("workspace git/gh credential shims", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(shortTemp, "gitshims-"));
  });

  afterEach(async () => {
    setGitCredentialSourceForTesting(null);
    setAgentGitCredentials("zeros");
    await closeGitCredentialBrokerForTesting();
    await rm(dir, { recursive: true, force: true });
  });

  // Cloud-worker identity projection uses Linux uid/gid and ownership
  // semantics. macOS exercises the ordinary same-user broker path elsewhere;
  // asking it to grant a Linux worker identity is an invalid production state.
  it("serves the current credential to GitHub without putting it in the shell environment", async () => {
    let token = "first-broker-secret";
    setGitCredentialSourceForTesting({
      supports({ protocol, host }) {
        return protocol === "https" && host === "github.com";
      },
      async getCredential() {
        return { username: "x-access-token", password: token };
      },
    });

    const prepared = await prepareGitCredentialShellEnvironment(
      "workspace:test",
      process.env.PATH ?? "",
    );
    expect(prepared).not.toBeNull();
    const env = {
      ...process.env,
      ...prepared!.env,
    };
    expect(Object.values(prepared!.env).join("\n")).not.toContain(token);
    const shimDir = prepared!.env.PATH.split(path.delimiter)[0]!;
    const gitShim = path.join(shimDir, "git");

    const first = await runFile(gitShim, ["credential", "fill"], {
      env,
      input: "protocol=https\nhost=github.com\n\n",
    });
    expect(first.stdout).toContain("username=x-access-token");
    expect(first.stdout).toContain("password=first-broker-secret");

    token = "rotated-broker-secret";
    const rotated = await runFile(gitShim, ["credential", "fill"], {
      env,
      input: "protocol=https\nhost=github.com\n\n",
    });
    expect(rotated.stdout).toContain("password=rotated-broker-secret");
    expect(rotated.stdout).not.toContain("first-broker-secret");
  });

  it("keeps the user's normal credential helper for non-GitHub hosts", async () => {
    setGitCredentialSourceForTesting({
      supports({ protocol, host }) {
        return protocol === "https" && host === "github.com";
      },
      async getCredential() {
        return {
          username: "x-access-token",
          password: "github-only-secret",
        };
      },
    });
    const fallbackHelper = path.join(dir, "fallback-helper");
    await writeFile(
      fallbackHelper,
      "#!/bin/sh\nprintf 'username=fallback\\npassword=other-host\\n'\n",
    );
    await chmod(fallbackHelper, 0o700);
    const prepared = await prepareGitCredentialShellEnvironment(
      "workspace:test",
      process.env.PATH ?? "",
    );
    const env = { ...process.env, ...prepared!.env };
    const gitShim = path.join(
      prepared!.env.PATH.split(path.delimiter)[0]!,
      "git",
    );

    const result = await runFile(
      gitShim,
      ["-c", `credential.helper=${fallbackHelper}`, "credential", "fill"],
      {
        env,
        input: "protocol=https\nhost=gitlab.com\n\n",
      },
    );
    expect(result.stdout).toContain("username=fallback");
    expect(result.stdout).toContain("password=other-host");
    expect(result.stdout).not.toContain("github-only-secret");
  });

  it("falls back to the real Git helper chain after the engine broker is gone", async () => {
    setGitCredentialSourceForTesting({
      supports({ protocol, host }) {
        return protocol === "https" && host === "github.com";
      },
      async getCredential() {
        return { username: "x-access-token", password: "broker-secret" };
      },
    });
    const fallbackHelper = path.join(dir, "fallback-helper");
    await writeFile(
      fallbackHelper,
      "#!/bin/sh\nprintf 'username=ambient\\npassword=surviving-helper\\n'\n",
    );
    await chmod(fallbackHelper, 0o700);
    await writeFile(
      path.join(dir, ".gitconfig"),
      `[credential]\n\thelper = ${fallbackHelper}\n`,
    );
    const prepared = await prepareGitCredentialShellEnvironment(
      "workspace:test",
      process.env.PATH ?? "",
    );
    const env = {
      ...process.env,
      ...prepared!.env,
      ZEROS_GIT_AUTH_SOCKET: path.join(dir, "dead-broker.sock"),
      ZEROS_GIT_AUTH_BROKER_PID: "2147483647",
      HOME: dir,
      XDG_CONFIG_HOME: dir,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ASKPASS: "/usr/bin/false",
      GIT_TERMINAL_PROMPT: "0",
    };
    const gitShim = path.join(
      prepared!.env.PATH.split(path.delimiter)[0]!,
      "git",
    );

    const result = await runFile(
      gitShim,
      ["credential", "fill"],
      {
        env,
        input: "protocol=https\nhost=github.com\n\n",
      },
    );

    expect(result.stdout).toContain("username=ambient");
    expect(result.stdout).toContain("password=surviving-helper");
    expect(result.stdout).not.toContain("broker-secret");
  });

  it("falls back when a stale broker socket names a live reused PID", async () => {
    setGitCredentialSourceForTesting({
      supports({ protocol, host }) {
        return protocol === "https" && host === "github.com";
      },
      async getCredential() {
        return { username: "x-access-token", password: "broker-secret" };
      },
    });
    const fallbackHelper = path.join(dir, "fallback-helper-live-pid");
    await writeFile(
      fallbackHelper,
      "#!/bin/sh\nprintf 'username=ambient\\npassword=surviving-helper\\n'\n",
    );
    await chmod(fallbackHelper, 0o700);
    await writeFile(
      path.join(dir, ".gitconfig"),
      `[credential]\n\thelper = ${fallbackHelper}\n`,
    );
    const prepared = await prepareGitCredentialShellEnvironment(
      "workspace:test",
      process.env.PATH ?? "",
    );
    const env = {
      ...process.env,
      ...prepared!.env,
      ZEROS_GIT_AUTH_SOCKET: path.join(dir, "stale-reused-pid.sock"),
      ZEROS_GIT_AUTH_BROKER_PID: String(process.pid),
      HOME: dir,
      XDG_CONFIG_HOME: dir,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ASKPASS: "/usr/bin/false",
      GIT_TERMINAL_PROMPT: "0",
    };
    const gitShim = path.join(
      prepared!.env.PATH.split(path.delimiter)[0]!,
      "git",
    );

    const result = await runFile(gitShim, ["credential", "fill"], {
      env,
      input: "protocol=https\nhost=github.com\n\n",
    });

    expect(result.stdout).toContain("username=ambient");
    expect(result.stdout).toContain("password=surviving-helper");
    expect(result.stdout).not.toContain("broker-secret");
  });

  it("fails closed for an owned GitHub host while its credential is absent", async () => {
    setGitCredentialSourceForTesting({
      supports({ protocol, host }) {
        return protocol === "https" && host === "github.com";
      },
      async shouldHandle() {
        return true;
      },
      async getCredential() {
        return null;
      },
    });
    const fallbackHelper = path.join(dir, "fallback-helper");
    const fallbackLog = path.join(dir, "fallback-helper.log");
    await writeFile(
      fallbackHelper,
      `#!/bin/sh\nprintf 'called\\n' >> '${fallbackLog}'\nprintf 'username=ambient\\npassword=ambient-secret\\n'\n`,
    );
    await chmod(fallbackHelper, 0o700);
    const prepared = await prepareGitCredentialShellEnvironment(
      "workspace:test",
      process.env.PATH ?? "",
    );
    const env = { ...process.env, ...prepared!.env };
    const gitShim = path.join(
      prepared!.env.PATH.split(path.delimiter)[0]!,
      "git",
    );

    await expect(
      runFile(
        gitShim,
        ["-c", `credential.helper=${fallbackHelper}`, "credential", "fill"],
        {
          env,
          input: "protocol=https\nhost=github.com\n\n",
        },
      ),
    ).rejects.toMatchObject({
      stderr: expect.stringMatching(/told us to quit/i),
    });
    await expect(readFile(fallbackLog, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  // GIT_ASKPASS is process-global and is inherited by child git processes,
  // unlike the URL-scoped credential helper. A redirect target, a submodule, or
  // an LFS remote on a second host reaches the askpass, so it must answer only
  // for the authority its invocation was scoped to.
  it("refuses to hand the selected credential to a second host via GIT_ASKPASS", async () => {
    setGitCredentialSourceForTesting({
      supports({ protocol, host }) {
        return protocol === "https" && host === "github.com";
      },
      async getCredential() {
        return { username: "x-access-token", password: "owned-host-secret" };
      },
    });
    const invocation = await prepareGitCredentialInvocation({
      contextId: "workspace:test",
      protocol: "https",
      host: "github.com",
      authority: "github.com",
    });
    const askpass = invocation!.env.GIT_ASKPASS!;
    const env = { ...process.env, ...invocation!.env };

    // The owned host still gets both fields — git asks for them separately.
    const password = await runFile(
      askpass,
      ["Password for 'https://x-access-token@github.com': "],
      { env },
    );
    expect(password.stdout.trim()).toBe("owned-host-secret");
    const username = await runFile(
      askpass,
      ["Username for 'https://github.com': "],
      { env },
    );
    expect(username.stdout.trim()).toBe("x-access-token");

    for (const prompt of [
      "Password for 'https://x-access-token@gitlab.com': ",
      "Username for 'https://gitlab.com': ",
      // A lookalike host must not satisfy the scope check by suffix.
      "Password for 'https://x-access-token@github.com.evil.example': ",
    ]) {
      await expect(runFile(askpass, [prompt], { env })).rejects.toMatchObject({
        stdout: expect.not.stringContaining("owned-host-secret"),
      });
    }
  });

  it("serves a provider-specific username for a GitLab credential context", async () => {
    setGitCredentialSourceForTesting({
      supports({ protocol, host }) {
        return (
          protocol === "https" &&
          (host === "github.com" || host === "gitlab.com")
        );
      },
      async getCredential({ host }) {
        return host === "gitlab.com"
          ? { username: "oauth2", password: "gitlab-oauth-secret" }
          : null;
      },
    });
    const prepared = await prepareGitCredentialShellEnvironment(
      "workspace:test",
      process.env.PATH ?? "",
    );
    expect(prepared).not.toBeNull();

    const result = await runFile(prepared!.env.ZEROS_GIT_AUTH_HELPER, ["get"], {
      env: { ...process.env, ...prepared!.env },
      input: "protocol=https\nhost=gitlab.com\n\n",
    });
    expect(result.stdout).toContain("username=oauth2");
    expect(result.stdout).toContain("password=gitlab-oauth-secret");
  });

  it("gives gh the selected token only for the real gh child", async () => {
    let token: string | null = "gh-child-only-secret";
    setGitCredentialSourceForTesting({
      supports({ protocol, host }) {
        return protocol === "https" && host === "github.com";
      },
      async shouldHandle() {
        return true;
      },
      async getCredential() {
        return token ? { username: "x-access-token", password: token } : null;
      },
    });
    const fakeGh = path.join(dir, "real-gh");
    await writeFile(
      fakeGh,
      '#!/bin/sh\nprintf \'token=%s\\nargs=%s\\n\' "${GH_TOKEN-}" "$*"\n',
    );
    await chmod(fakeGh, 0o700);
    const prepared = await prepareGitCredentialShellEnvironment(
      "workspace:test",
      process.env.PATH ?? "",
    );
    expect(Object.values(prepared!.env).join("\n")).not.toContain(
      "gh-child-only-secret",
    );
    const env: Record<string, string | undefined> = {
      ...process.env,
      ...prepared!.env,
      ZEROS_REAL_GH_PATH: fakeGh,
    };
    delete env.GH_TOKEN;
    const ghShim = path.join(
      prepared!.env.PATH.split(path.delimiter)[0]!,
      "gh",
    );

    const connected = await runFile(ghShim, ["pr", "status"], { env });
    expect(connected.stdout).toBe(
      "token=gh-child-only-secret\nargs=pr status\n",
    );
    expect(env.GH_TOKEN).toBeUndefined();

    const authManagement = await runFile(ghShim, ["auth", "login"], { env });
    expect(authManagement.stdout).toBe("token=\nargs=auth login\n");

    token = null;
    await expect(
      runFile(ghShim, ["pr", "status"], { env }),
    ).rejects.toMatchObject({
      stderr: expect.stringMatching(
        /no usable credential.*selected GitHub authentication method/i,
      ),
    });
    const disconnected = await runFile(ghShim, ["auth", "status"], { env });
    expect(disconnected.stdout).toBe("token=\nargs=auth status\n");
  });

  describe("when agents use their own login", () => {
    const source = (token: () => string) => ({
      supports({ protocol, host }: { protocol: string; host: string }) {
        return protocol === "https" && host === "github.com";
      },
      async shouldHandle() {
        return true;
      },
      async getCredential() {
        return { username: "x-access-token", password: token() };
      },
    });

    it("refuses an agent or terminal request that carries no grant", async () => {
      setGitCredentialSourceForTesting(source(() => "zeros-selected-secret"));
      // A shell opened before the switch still holds the broker coordinates.
      const prepared = await prepareGitCredentialShellEnvironment("workspace:test", process.env.PATH ?? "");
      setAgentGitCredentials("own");
      const env = { ...process.env, ...prepared!.env };

      await expect(
        runFile(prepared!.env.ZEROS_GIT_AUTH_HELPER, ["get"], { env, input: "protocol=https\nhost=github.com\n\n" }),
      ).rejects.toSatisfy((error: unknown) => !JSON.stringify(error).includes("zeros-selected-secret"));

      const fakeGh = path.join(dir, "real-gh");
      await writeFile(fakeGh, '#!/bin/sh\nprintf \'token=%s\\n\' "${GH_TOKEN-}"\n');
      await chmod(fakeGh, 0o700);
      const ghShim = path.join(prepared!.env.PATH.split(path.delimiter)[0]!, "gh");
      const ghEnv: Record<string, string | undefined> = { ...env, ZEROS_REAL_GH_PATH: fakeGh };
      delete ghEnv.GH_TOKEN;
      expect((await runFile(ghShim, ["pr", "status"], { env: ghEnv })).stdout).toBe("token=\n");
    });

    it("runs the real Git with the person's own helper in a shell opened before the switch", async () => {
      setGitCredentialSourceForTesting(source(() => "zeros-selected-secret"));
      const prepared = await prepareGitCredentialShellEnvironment("workspace:test", process.env.PATH ?? "");
      setAgentGitCredentials("own");
      const ownHelper = path.join(dir, "own-helper");
      await writeFile(ownHelper, "#!/bin/sh\nprintf 'username=own-user\\npassword=own-login\\n'\n");
      await chmod(ownHelper, 0o700);
      await writeFile(path.join(dir, ".gitconfig"), `[credential]\n\thelper = ${ownHelper}\n`);
      const env = {
        ...process.env,
        ...prepared!.env,
        HOME: dir,
        XDG_CONFIG_HOME: dir,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
      };
      const gitShim = path.join(prepared!.env.PATH.split(path.delimiter)[0]!, "git");

      const result = await runFile(gitShim, ["credential", "fill"], { env, input: "protocol=https\nhost=github.com\n\n" });
      expect(result.stdout).toContain("password=own-login");
      expect(result.stdout).not.toContain("zeros-selected-secret");
    });

    it("serves the engine's grant from the current source until it is released", async () => {
      let token = "first-grant-secret";
      setGitCredentialSourceForTesting(source(() => token));
      setAgentGitCredentials("own");
      const invocation = await prepareGitCredentialInvocation({
        contextId: "workspace:grant",
        protocol: "https",
        host: "github.com",
        authority: "github.com",
      });
      expect(invocation!.env.ZEROS_GIT_AUTH_GRANT).toMatch(/^[0-9a-f]{64}$/);
      expect(Object.values(invocation!.env).join("\n")).not.toContain(token);
      const env = { ...process.env, ...invocation!.env };
      const prompt = "Password for 'https://x-access-token@github.com': ";
      expect((await runFile(invocation!.env.GIT_ASKPASS, [prompt], { env })).stdout.trim()).toBe("first-grant-secret");

      token = "rotated-grant-secret";
      expect((await runFile(invocation!.env.GIT_ASKPASS, [prompt], { env })).stdout.trim()).toBe("rotated-grant-secret");

      const withoutGrant: Record<string, string | undefined> = { ...env };
      delete withoutGrant.ZEROS_GIT_AUTH_GRANT;
      await expect(runFile(invocation!.env.GIT_ASKPASS, [prompt], { env: withoutGrant }))
        .rejects.toSatisfy((error: unknown) => !JSON.stringify(error).includes("rotated-grant-secret"));

      invocation!.release?.();
      await expect(runFile(invocation!.env.GIT_ASKPASS, [prompt], { env }))
        .rejects.toSatisfy((error: unknown) => !JSON.stringify(error).includes("rotated-grant-secret"));
    });

    it("renews a grant before the retry after a rejected credential", async () => {
      let token = "expiring-grant-secret";
      setGitCredentialSourceForTesting({
        ...source(() => token),
        async credentialFingerprint() {
          return token;
        },
        async refreshAfterAuthenticationFailure() {
          token = "renewed-grant-secret";
          return true;
        },
      });
      setAgentGitCredentials("own");
      const startedAt = Date.now();
      const now = vi.spyOn(Date, "now").mockReturnValue(startedAt);
      try {
        const invocation = await prepareGitCredentialInvocation({
          contextId: "workspace:renew",
          protocol: "https",
          host: "github.com",
          authority: "github.com",
        });
        now.mockReturnValue(startedAt + 4 * 60_000);
        expect(await refreshGitCredentialAfterAuthenticationFailure(invocation!)).toBe(true);
        now.mockReturnValue(startedAt + 6 * 60_000);
        const env = { ...process.env, ...invocation!.env };
        const prompt = "Password for 'https://x-access-token@github.com': ";
        expect((await runFile(invocation!.env.GIT_ASKPASS, [prompt], { env })).stdout.trim()).toBe("renewed-grant-secret");
        now.mockReturnValue(startedAt + 10 * 60_000);
        await expect(runFile(invocation!.env.GIT_ASKPASS, [prompt], { env })).rejects.toBeDefined();
      } finally {
        now.mockRestore();
      }
    });

    it("finds the person's own GitHub login without prompting", async () => {
      // Keep a runner's system-wide helper out of the fixture.
      const gitBinary = path.join(dir, "git-without-system-config");
      await writeFile(gitBinary, `#!/bin/sh\nGIT_CONFIG_NOSYSTEM=1 exec '${(await execFileAsync("which", ["git"])).stdout.trim()}' "$@"\n`);
      await chmod(gitBinary, 0o700);
      const none = path.join(dir, "no-login-home");
      const own = path.join(dir, "own-login-home");
      await mkdir(none, { recursive: true });
      await mkdir(own, { recursive: true });
      const helper = path.join(dir, "probe-helper");
      await writeFile(helper, "#!/bin/sh\n[ \"${1:-}\" = get ] || exit 0\nprintf 'username=own\\npassword=own-login\\n'\n");
      await chmod(helper, 0o700);
      await writeFile(path.join(own, ".gitconfig"), `[credential]\n\thelper = ${helper}\n`);
      const startedAt = Date.now();
      await expect(hasAmbientGitHubCredential({ gitBinary, home: none })).resolves.toBe(false);
      expect(Date.now() - startedAt).toBeLessThan(5_000);
      await expect(hasAmbientGitHubCredential({ gitBinary, home: own })).resolves.toBe(true);
    });

    it("keeps broker variables and shim directories out of agent environments", async () => {
      setGitCredentialSourceForTesting(source(() => "unused"));
      const prepared = await prepareGitCredentialShellEnvironment("workspace:test", process.env.PATH ?? "");
      const inherited = { ...prepared!.env, ZEROS_GIT_AUTH_GRANT: "a".repeat(64), HOME: dir };

      expect(withoutAgentGitCredentialBroker(inherited)).toBe(inherited);
      setAgentGitCredentials("own");
      const own = withoutAgentGitCredentialBroker(inherited);
      expect(Object.keys(own).filter((name) => /^ZEROS_(GIT_AUTH|REAL)_/.test(name))).toEqual([]);
      expect(own.PATH.split(path.delimiter).some((entry) => path.basename(entry).startsWith("zeros-git-auth-"))).toBe(false);
      expect(own.PATH).toBe(prepared!.env.PATH.split(path.delimiter).slice(1).join(path.delimiter));
      expect(own.HOME).toBe(dir);
    });
  });
});
