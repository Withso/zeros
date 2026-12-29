// Git trusts every file of a new workspace soon after it was made, and nobody's work in it is touched or held up for that.
import fs from "node:fs";
import { mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { archiveWorkspace, closeState, createWorkspace, deleteWorkspace, restoreWorkspace } from "..";
import { adoptExistingWorktree, createWorkspaceFromBranch } from "../cross-tool";
import * as gitCommands from "../git-exec";
import { clearLeftIndexLocks, indexRefreshSettled, makingCheckout, refreshIndexLater, stopIndexRefresh, stopIndexRefreshes } from "../index-refresh";
import { getLoginShellPath } from "../../agents/adapters/shared/login-shell-path";
import { withWorkspaceMutation } from "../mutation-lock";
import { beginWorkspaceLifecycle, worktreesRoot } from "../state";
import { migrateWorktreesToNewRoot, reconcileInterruptedWorkspaceLifecycles } from "../worktree";
import { around, checkout, common, early, git, indexOf, leftovers, refresh, repoRoot, sameSecond, second, untrusted, withoutChangeTime, workdir } from "./index-refresh-checkout";
import { sleep } from "./lfs-server";

vi.mock("../../agents/adapters/shared/login-shell-path", () => ({ getLoginShellPath: vi.fn(async () => "") }));

/** Replaces a function of the file system in every module, until the returned function is called. */
function patchedFile<T extends object>(owner: T, name: keyof T, by: (real: (...args: unknown[]) => unknown) => unknown): () => void {
  const real = owner[name], change = (to: unknown) => { (owner as Record<keyof T, unknown>)[name] = to; syncBuiltinESMExports(); };
  change(by(real as (...args: unknown[]) => unknown));
  return () => change(real);
}

describe("every way to make a workspace", () => {
  it("a new one", async () => {
    await early();
    const made = await createWorkspace({ repoRoot });
    expect(await untrusted(made.path)).toBeGreaterThan(0);
    await indexRefreshSettled(made.workspaceId);
    expect([await untrusted(made.path), await git(made.path, "status", "--porcelain"), await leftovers()]).toEqual([0, "", []]);
  });

  it("one that comes back from the archive, with its edits", async () => {
    const made = await createWorkspace({ repoRoot });
    await writeFile(path.join(made.path, "src/1.txt"), "edited\n");
    await archiveWorkspace({ workspaceId: made.workspaceId, stashUncommitted: true });
    await early();
    const back = await restoreWorkspace(made.workspaceId);
    await sameSecond(back.path);
    await indexRefreshSettled(made.workspaceId);
    expect([await untrusted(back.path), await git(back.path, "status", "--porcelain"), await leftovers()]).toEqual([0, " M src/1.txt\n", []]);
  });

  it("one for another app's branch", async () => {
    await git(repoRoot, "branch", "theirs");
    await early();
    const made = await createWorkspaceFromBranch({ repoRoot, branchName: "theirs" });
    expect(await untrusted(made.path)).toBeGreaterThan(0);
    await indexRefreshSettled(made.workspaceId);
    expect([await untrusted(made.path), await git(made.path, "status", "--porcelain"), await leftovers()]).toEqual([0, "", []]);
  });

  it("another app's own folder", async () => {
    const folder = await checkout("theirs");
    const taken = await adoptExistingWorktree({ repoRoot, worktreePath: folder, branchName: "theirs" });
    await indexRefreshSettled(taken.workspaceId);
    expect([await untrusted(folder), await git(folder, "status", "--porcelain"), await leftovers()]).toEqual([0, "", []]);
  });

  it("many at once take turns", async () => {
    const folders = await Promise.all(["a", "b", "c", "d"].map(name => checkout(name)));
    const real = gitCommands.runGit;
    let now = 0, most = 0, ran = 0;
    vi.spyOn(gitCommands, "runGit").mockImplementation(async (cwd, args, options) => {
      if (!args.includes("--refresh")) return real(cwd, args, options);
      ran++;
      most = Math.max(most, ++now);
      try { await sleep(50); return await real(cwd, args, options); } finally { now--; }
    });
    await Promise.all(folders.map((folder, at) => refresh(folder, String(at))));
    expect([ran, most]).toEqual([4, 1]);
    expect(await Promise.all(folders.map(untrusted))).toEqual([0, 0, 0, 0]);
  });
});

describe("a workspace that is being made comes first", () => {
  /** Holds up the next checkout for longer than a refresh needs, and tells in which order it and the refresh ran. */
  const slowCheckout = () => {
    const real = gitCommands.runGit, order: string[] = [];
    vi.spyOn(gitCommands, "runGit").mockImplementation(async (cwd, args, options) => {
      if (args.includes("--refresh")) order.push("refresh");
      if (args[0] !== "worktree" || args[1] !== "add") return real(cwd, args, options);
      await sleep(2_500);
      try { return await real(cwd, args, options); } finally { order.push("checkout"); }
    });
    return order;
  };

  it.each(["a new one", "one for another app's branch", "one from the archive"])("%s", async how => {
    const folder = await checkout();
    await git(repoRoot, "branch", "theirs");
    const archived = how === "one from the archive" ? await createWorkspace({ repoRoot }) : undefined;
    if (archived) await archiveWorkspace({ workspaceId: archived.workspaceId, stashUncommitted: true });
    const order = slowCheckout();
    refreshIndexLater("one", folder);
    if (archived) await restoreWorkspace(archived.workspaceId);
    else if (how === "a new one") await createWorkspace({ repoRoot });
    else await createWorkspaceFromBranch({ repoRoot, branchName: "theirs" });
    await indexRefreshSettled("one");
    expect(order).toEqual(["checkout", "refresh"]);
    expect(await untrusted(folder)).toBe(0);
  });

  /** A refresh whose first Git would work for longer than a test may take, and what happens in which order. */
  const longRefresh = (long: (time: number) => boolean = time => time === 1) => {
    const real = gitCommands.runGit, order: string[] = [];
    let times = 0;
    vi.spyOn(gitCommands, "runGit").mockImplementation(async (cwd, args, options) => {
      if (args[0] === "worktree") order.push(args[1]!);
      if (!args.includes("--refresh")) return real(cwd, args, options);
      order.push("refresh");
      if (!long(++times)) return real(cwd, args, options);
      try { return await real(cwd, ["cat-file", "--batch"], { signal: options!.signal, timeoutMs: 60_000 }); } finally { order.push("stopped"); }
    });
    return order;
  };

  it("a refresh that already works stops for it, and gets another turn", async () => {
    const folder = await checkout(), order = longRefresh();
    refreshIndexLater("one", folder);
    await vi.waitFor(() => expect(order).toEqual(["refresh"]), { timeout: 5_000 });
    const made = await createWorkspace({ repoRoot });
    await indexRefreshSettled("one");
    expect(order.slice(0, 4)).toEqual(["refresh", "stopped", "add", "refresh"]);
    await indexRefreshSettled(made.workspaceId);
    expect([await untrusted(folder), await untrusted(made.path), await leftovers()]).toEqual([0, 0, []]);
  });

  it("but only once, so that it ends where many are made one after the other", async () => {
    const folder = await checkout(), order = longRefresh(time => time < 3);
    refreshIndexLater("one", folder);
    await vi.waitFor(() => expect(order).toEqual(["refresh"]), { timeout: 5_000 });
    await makingCheckout(async () => {});
    await vi.waitFor(() => expect(order).toEqual(["refresh", "stopped", "refresh"]), { timeout: 5_000 });
    await makingCheckout(() => sleep(300));
    expect(order).toHaveLength(3);
    await stopIndexRefresh("one");
    expect([order.length, await leftovers()]).toEqual([4, []]);
  });

  it("one that can't be made holds nothing up", async () => {
    const folder = await checkout();
    await expect(createWorkspaceFromBranch({ repoRoot, branchName: "nowhere" })).rejects.toThrow();
    await refresh(folder);
    expect(await untrusted(folder)).toBe(0);
  });

  it("a refresh that waits for it is stopped at once", async () => {
    const folder = await checkout(), order = slowCheckout(), made = createWorkspace({ repoRoot });
    refreshIndexLater("one", folder);
    await sleep(1_500);
    await stopIndexRefresh("one");
    expect([order, await leftovers()]).toEqual([[], []]);
    await made;
  });
});

describe("what a person or an agent does meanwhile", () => {
  it("an edit of the same size in the second of the checkout stays an edit", async () => {
    const folder = await checkout(), file = path.join(folder, "src/1.txt"), listed = (await stat(await indexOf(folder))).mtime;
    await withoutChangeTime(folder);
    await writeFile(file, "two 1\n");
    await utimes(file, listed, listed);
    expect(await git(folder, "status", "--porcelain")).toBe(" M src/1.txt\n");
    await refresh(folder);
    expect(await git(folder, "status", "--porcelain")).toBe(" M src/1.txt\n");
    expect(await untrusted(folder)).toBeLessThan(2);
  });

  it("an edit of the same size just after Git compared the file stays an edit", async () => {
    const folder = await checkout(), file = path.join(folder, "src/1.txt");
    await withoutChangeTime(folder);
    let now = 0;
    const done = around("before", async () => {
      // Written again with the same content, so that Git takes over the new time.
      now = second(Date.now());
      await writeFile(file, "one 1\n");
      await utimes(file, now, now);
      // Git writes the copy in a later second than it saw the file.
      await sleep(1_010 - Date.now() % 1_000);
    });
    refreshIndexLater("one", folder);
    await indexRefreshSettled("one");
    done();
    await writeFile(file, "two 1\n");
    await utimes(file, now, now);
    expect(await git(folder, "status", "--porcelain")).toBe(" M src/1.txt\n");
  });

  it("a setting that hides such an edit and comes while Git works on the copy counts, too", async () => {
    const folder = await checkout(), index = await indexOf(folder), before = (await stat(index)).mtimeMs;
    const done = around("after", () => git(folder, "config", "core.trustctime", "false"));
    await refresh(folder);
    done();
    expect((await stat(index)).mtimeMs).toBe(before);
  });

  it("a file staged after the copy was made is kept, and the list stays theirs", async () => {
    const folder = await checkout(), index = await indexOf(folder);
    let theirs: Buffer | undefined;
    const done = around("after", async () => {
      await writeFile(path.join(folder, "new.txt"), "new\n");
      await git(folder, "add", "new.txt");
      theirs = await readFile(index);
    });
    await refresh(folder);
    done();
    expect(await git(folder, "status", "--porcelain")).toBe("A  new.txt\n");
    expect((await readFile(index)).equals(theirs!)).toBe(true);
    expect(await leftovers()).toEqual([]);
  });

  it("another command's lock stays, and so does the list", async () => {
    const folder = await checkout(), index = await indexOf(folder), before = await readFile(index);
    const done = around("after", () => writeFile(`${index}.lock`, "theirs"));
    await refresh(folder);
    done();
    expect([(await readFile(index)).equals(before), await readFile(`${index}.lock`, "utf8")]).toEqual([true, "theirs"]);
    await rm(`${index}.lock`);
    expect(await leftovers()).toEqual([]);
  });

  it("add and commit over and over from the start: nothing fails and nothing is lost", async () => {
    const until = Date.now() + 4_000, folders = await Promise.all(["a", "b", "c"].map(name => checkout(name)));
    for (const [at, folder] of folders.entries()) refreshIndexLater(String(at), folder);
    const counts = await Promise.all(folders.map(async (folder, at) => {
      let made = 0;
      for (; Date.now() < until; made++) {
        await writeFile(path.join(folder, `new-${made}.txt`), "new\n");
        await git(folder, "add", `new-${made}.txt`);
        if (made % 3 === 0) await git(folder, "commit", "-q", "-m", String(made));
        // Again and again, so that refreshes happen in between.
        if (made % 5 === 0) refreshIndexLater(String(at), folder);
      }
      await indexRefreshSettled(String(at));
      return made;
    }));
    for (const [at, folder] of folders.entries()) {
      expect((await git(folder, "ls-files", "new-*")).split("\n").filter(Boolean)).toHaveLength(counts[at]!);
      expect(await git(folder, "status", "--porcelain")).not.toMatch(/^(\?\?|.[MD])/m);
    }
    expect(await leftovers()).toEqual([]);
  }, 20_000);

  it("waits for Zeros' own work in the workspace, and then sees that the list changed", async () => {
    const folder = await checkout();
    let release!: () => void;
    const held = withWorkspaceMutation(folder, async () => {
      await new Promise<void>(resolve => { release = resolve; });
      await writeFile(path.join(folder, "new.txt"), "new\n");
      await git(folder, "add", "new.txt");
    });
    const done = around("after", () => { setTimeout(release, 50); });
    await refresh(folder);
    await held;
    done();
    expect([await git(folder, "status", "--porcelain"), await leftovers()]).toEqual(["A  new.txt\n", []]);
  });
});

describe("an early end leaves nothing behind", () => {
  it.each(["archive", "delete"])("%s while it waits, without waiting for it", async how => {
    const made = await createWorkspace({ repoRoot });
    const started = around("before", () => {});
    const end = how === "archive" ? archiveWorkspace({ workspaceId: made.workspaceId, stashUncommitted: true }) : deleteWorkspace({ workspaceId: made.workspaceId, includeBranch: true });
    await end;
    await indexRefreshSettled(made.workspaceId);
    expect(started).toThrow();
    expect([fs.existsSync(made.path), await leftovers()]).toEqual([false, []]);
  });

  it.each(["archive", "delete"])("%s while Git works on the copy", async how => {
    const made = await createWorkspace({ repoRoot });
    let end: Promise<unknown> | undefined;
    const started = around("before", () => {
      end = how === "archive" ? archiveWorkspace({ workspaceId: made.workspaceId, stashUncommitted: true }) : deleteWorkspace({ workspaceId: made.workspaceId, includeBranch: true });
    });
    await indexRefreshSettled(made.workspaceId);
    started();
    await end;
    expect([fs.existsSync(made.path), await leftovers()]).toEqual([false, []]);
  });

  it.each(["the rules for Git LFS", "the shell's path"])("archive while it looks up %s", async what => {
    await writeFile(path.join(repoRoot, ".gitattributes"), "*.png filter=lfs\n");
    await git(repoRoot, "add", ".");
    await git(repoRoot, "commit", "-q", "-m", "rules");
    await git(repoRoot, "push", "-q");
    const made = await createWorkspace({ repoRoot }), real = gitCommands.runGitRead;
    let limit: number | undefined, asked = false;
    vi.spyOn(gitCommands, "engineLfsBinary").mockReturnValue(null);
    if (what === "the shell's path") vi.mocked(getLoginShellPath).mockImplementationOnce(() => { asked = true; return new Promise(() => {}); });
    else vi.spyOn(gitCommands, "runGitRead").mockImplementation(async (cwd, args, options) => {
      if (asked || !args.includes(":(glob)**/.gitattributes")) return real(cwd, args, options);
      [asked, limit] = [true, options?.timeoutMs];
      return gitCommands.runGit(cwd, ["cat-file", "--batch"], { ...options, timeoutMs: 60_000 });
    });
    await vi.waitFor(() => expect(asked).toBe(true), { timeout: 5_000 });
    if (what === "the rules for Git LFS") expect(limit).toBeLessThanOrEqual(10_000);
    await archiveWorkspace({ workspaceId: made.workspaceId, stashUncommitted: true });
    expect([fs.existsSync(made.path), await leftovers()]).toEqual([false, []]);
  });

  it("a workspace moves to another folder while Git works on the copy: Git ends first", async () => {
    await createWorkspace({ repoRoot });
    const real = gitCommands.runGit, order: string[] = [];
    vi.spyOn(gitCommands, "runGit").mockImplementation(async (cwd, args, options) => {
      if (args[1] === "move") order.push("move");
      if (!args.includes("--refresh")) return real(cwd, args, options);
      order.push("refresh");
      try { return await real(cwd, ["cat-file", "--batch"], { signal: options!.signal, timeoutMs: 60_000 }); } finally { order.push("stopped"); }
    });
    await vi.waitFor(() => expect(order).toEqual(["refresh"]), { timeout: 5_000 });
    expect(await migrateWorktreesToNewRoot(worktreesRoot(), path.join(workdir, "moved"))).toEqual({ moved: 1, failed: 0 });
    expect([order, await leftovers()]).toEqual([["refresh", "stopped", "move"], []]);
  });

  it("Zeros quits while Git works on the copy: Git ends first", async () => {
    const folder = await checkout(), index = await indexOf(folder), before = await readFile(index), real = gitCommands.runGit;
    let ended = false, quit: Promise<void> | undefined;
    vi.spyOn(gitCommands, "runGit").mockImplementation(async (cwd, args, options) => {
      if (!args.includes("--refresh")) return real(cwd, args, options);
      setTimeout(() => { quit = stopIndexRefreshes().then(() => { expect(ended).toBe(true); }); }, 20);
      // A Git that would work for longer than this test may take.
      try { return await real(cwd, ["cat-file", "--batch"], { signal: options!.signal, timeoutMs: 60_000 }); } finally { ended = true; }
    });
    refreshIndexLater("one", folder);
    await indexRefreshSettled("one");
    await vi.waitFor(() => expect(quit).toBeDefined());
    await quit;
    expect([(await readFile(index)).equals(before), await leftovers()]).toEqual([true, []]);
  });

  it("closing the state stops the one that works, and nothing that waits or comes later begins", async () => {
    const real = gitCommands.runGit, asked: string[] = [];
    let ended = false;
    vi.spyOn(gitCommands, "runGit").mockImplementation(async (cwd, args, options) => {
      if (!args.includes("--refresh")) return real(cwd, args, options);
      asked.push(path.basename(cwd));
      try { return await real(cwd, ["cat-file", "--batch"], { signal: options!.signal, timeoutMs: 60_000 }); } finally { ended = true; }
    });
    const [one, two, three] = await Promise.all(["one", "two", "three"].map(name => checkout(name)));
    refreshIndexLater("one", one!);
    await vi.waitFor(() => expect(asked).toEqual(["one"]), { timeout: 5_000 });
    refreshIndexLater("two", two!);
    const running = ["one", "two"].map(indexRefreshSettled);
    closeState();
    refreshIndexLater("three", three!);
    expect(stopIndexRefresh("three")).toBeUndefined();
    await Promise.all(running);
    expect([asked, ended, await leftovers()]).toEqual([["one"], true, []]);
  });

  it("a workspace that is made without an engine, as in other tests, gets none", async () => {
    await stopIndexRefreshes();
    const made = await createWorkspace({ repoRoot });
    expect(stopIndexRefresh(made.workspaceId)).toBeUndefined();
  });

  it("the folder disappears by itself, without a word", async () => {
    const said = vi.spyOn(console, "warn").mockImplementation(() => {}), folder = await checkout();
    const done = around("before", async () => { await rm(folder, { recursive: true }); await git(repoRoot, "worktree", "prune"); });
    await refresh(folder);
    done();
    refreshIndexLater("one", folder);
    await indexRefreshSettled("one");
    expect(said).not.toHaveBeenCalled();
    expect(await leftovers()).toEqual([]);
  });

  it("a workspace that waits for its turn is stopped at once, and the next one still gets its turn", async () => {
    const [a, b, c] = await Promise.all(["a", "b", "c"].map(name => checkout(name)));
    const real = gitCommands.runGit;
    let release!: () => void, first = true;
    const holding = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(gitCommands, "runGit").mockImplementation(async (cwd, args, options) => {
      if (args.includes("--refresh") && first) { first = false; await holding; }
      return real(cwd, args, options);
    });
    refreshIndexLater("a", a!);
    await vi.waitFor(() => expect(first).toBe(false), { timeout: 3_000 });
    refreshIndexLater("b", b!);
    refreshIndexLater("c", c!);
    await sleep(1_200);
    await stopIndexRefresh("b");
    release();
    await Promise.all(["a", "c"].map(indexRefreshSettled));
    expect([await untrusted(a!), await untrusted(b!) > 0, await untrusted(c!)]).toEqual([0, true, 0]);
  });

  it("a failed refresh is only a line in the log", async () => {
    const said = vi.spyOn(console, "warn").mockImplementation(() => {}), folder = await checkout(), index = await indexOf(folder), before = await readFile(index);
    const done = around("after", () => { throw new Error("no space left"); });
    await refresh(folder);
    done();
    expect(said).toHaveBeenCalledTimes(1);
    expect([(await readFile(index)).equals(before), await leftovers()]).toEqual([true, []]);
  });

  const killed = async (folder: string) => {
    const left = path.join(common(), "zeros-index-999999999-abcdef");
    await mkdir(left);
    await writeFile(path.join(left, "index"), "copy");
    await fs.promises.link(path.join(left, "index"), `${await indexOf(folder)}.lock`);
  };

  it("the next start removes a lock that a killed Zeros left in a workspace", async () => {
    const folder = await checkout();
    await killed(folder);
    await clearLeftIndexLocks([path.join(workdir, "nowhere"), repoRoot]);
    expect([await leftovers(), await git(folder, "status", "--porcelain")]).toEqual([[], ""]);
  });

  it("looks a repository up once, however often it is named, and never blocks for it", async () => {
    const looked: string[] = [], blocked: unknown[] = [], restore = (["lstat", "readdir"] as const).map(name => patchedFile(fs.promises, name, real => (...args: unknown[]) => { if (args[0] === common()) looked.push(name); return real(...args); }));
    restore.push(...(["lstatSync", "realpathSync", "openSync", "readFileSync", "readdirSync", "statSync"] as const).map(name => patchedFile(fs, name, real => Object.assign((...args: unknown[]) => { blocked.push(args[0]); return real(...args); }, real))));
    try {
      await clearLeftIndexLocks([...Array<string>(500).fill(repoRoot), `${repoRoot}/`, path.join(repoRoot, "..", "repo")]);
    } finally { for (const end of restore) end(); }
    expect([looked, blocked.filter(file => String(file).startsWith(workdir))]).toEqual([["lstat", "readdir"], []]);
  });

  it("a drive that doesn't answer is left behind, and with two of them the next repository waits until one does", async () => {
    const folder = await checkout(), slow = (name: string) => path.join(workdir, name), asked = new Map<string, () => void>();
    let open = 0, most = 0;
    await killed(folder);
    const restore = patchedFile(fs.promises, "lstat", real => (...args: unknown[]) => {
      if (!String(args[0]).startsWith(slow("slow"))) return real(...args);
      most = Math.max(most, ++open);
      return new Promise((_, reject) => { asked.set(path.basename(path.dirname(String(args[0]))), () => { open--; reject(Object.assign(new Error("gone"), { code: "ENOENT" })); }); });
    });
    try {
      const ended = clearLeftIndexLocks(["slow-1", "slow-2", "slow-3"].map(slow).concat(repoRoot));
      await vi.waitFor(() => expect([...asked.keys()]).toEqual(["slow-1", "slow-2"]), { timeout: 5_000 });
      asked.get("slow-1")!();
      await vi.waitFor(() => expect([...asked.keys()]).toEqual(["slow-1", "slow-2", "slow-3"]), { timeout: 5_000 });
      expect(await leftovers()).not.toEqual([]);
      asked.get("slow-2")!();
      await ended;
      expect([await leftovers(), most]).toEqual([[], 2]);
      await clearLeftIndexLocks([slow("slow-4"), repoRoot]);
      const quit = new AbortController(), stopped = clearLeftIndexLocks([slow("slow-5"), slow("slow-6"), repoRoot], quit.signal);
      await vi.waitFor(() => expect(asked.has("slow-6")).toBe(true), { timeout: 5_000 });
      quit.abort();
      await stopped;
    } finally { restore(); }
  });

  it("and does so before it finishes what was interrupted in a workspace", async () => {
    const made = await createWorkspace({ repoRoot });
    await stopIndexRefresh(made.workspaceId);
    await killed(made.path);
    beginWorkspaceLifecycle({
      workspaceId: made.workspaceId, operation: "create", phase: "work-applied", sourcePath: made.path, targetPath: made.path,
      sourceBranch: made.branch, targetBranch: made.branch, createFrom: null, archiveSnapshot: null, archivedHead: null,
      adaptations: [], payload: {}, includeBranch: true, startedAt: Date.now(),
    });
    expect(await reconcileInterruptedWorkspaceLifecycles()).toEqual({ recovered: 1, failed: 0 });
    expect([await leftovers(), fs.existsSync(made.path)]).toEqual([[], true]);
  });
});
