import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmod, link, mkdir, open, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CloudWorkspaceEnvironment } from "@zeros/protocol/cloud-v2-relay";
import { reloadSeededEnvironment, seedEnvironment } from "../environment-seed";
import { FileService } from "../files";
import { repositoryFixture } from "./repository-fixture";

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, link: vi.fn(actual.link), rename: vi.fn(actual.rename) };
});

const material = (): CloudWorkspaceEnvironment => ({ versionId: randomUUID(), repositoryId: "42", variables: { APP_SECRET: "synthetic-app-secret" },
  files: [{ path: ".env.local", content: "VALUE=synthetic-file-secret\n" }, { path: "private-env/.env.local", content: "VALUE=synthetic-nested-secret\n" }] });
async function fixture() {
  const f = await repositoryFixture(), environment = material();
  await writeFile(join(f.root, ".gitignore"), ".env*\nprivate-env/\n");
  const seed = (input = environment, signal = new AbortController().signal) => seedEnvironment(f.scope, f.state, input, signal);
  const journal = () => readFile(join(f.state, "environment-seed", "manifest.json"), "utf8").then(JSON.parse);
  return { ...f, environment, seed, journal };
}
describe("durable cloud environment seeds", () => {
  it("writes ignored untracked paths with private modes and journals no values", async () => {
    const f = await fixture(); await f.seed();
    for (const file of f.environment.files) {
      expect(await readFile(join(f.root, file.path), "utf8") === file.content).toBe(true);
      expect((await stat(join(f.root, file.path))).mode & 0o777).toBe(0o600);
    }
    const journal = await f.journal();
    expect(journal).toMatchObject({ complete: true, workspace: f.scope.key, versionId: f.environment.versionId });
    for (const value of [...Object.values(f.environment.variables), ...f.environment.files.map(file => file.content)])
      expect(JSON.stringify(journal).includes(value)).toBe(false);
    expect(await f.git("diff", "--cached", "--name-only")).toBe("");
  });
  it("keeps a file recreated by the user after Settings removed it", async () => {
    const f = await fixture(); await f.seed();
    const file = f.environment.files[0]!;
    const path = join(f.root, file.path);
    const signal = new AbortController().signal;
    await reloadSeededEnvironment(f.scope, f.state, undefined, signal);
    await writeFile(path, file.content);
    const updated = { ...file, content: "VALUE=synthetic-settings\n" };
    await expect(reloadSeededEnvironment(f.scope, f.state, { ...f.environment, files: [updated] }, signal)).resolves.toBe(1);
    await expect(reloadSeededEnvironment(f.scope, f.state, { ...f.environment, files: [updated] }, signal)).resolves.toBe(1);
    expect((await readFile(path, "utf8")) === file.content).toBe(true);
  });
  it("preserves completed edits and deletions on a fresh seed service", async () => {
    const f = await fixture(); await f.seed();
    await writeFile(join(f.root, ".env.local"), "user-edited\n");
    await rm(join(f.root, "private-env/.env.local"));
    await f.seed();
    expect(await readFile(join(f.root, ".env.local"), "utf8")).toBe("user-edited\n");
    await expect(stat(join(f.root, "private-env/.env.local"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(f.seed({ ...f.environment, versionId: randomUUID() })).rejects.toMatchObject({ code: "cloud_environment_pin_changed" });
    await expect(seedEnvironment(f.scope, f.state, undefined, new AbortController().signal)).rejects.toMatchObject({ code: "cloud_environment_pin_changed" });
  });
  it("restores a file removed by Settings while preserving a user's deliberate deletion", async () => {
    const f = await fixture(); await f.seed();
    const [managed, userDeleted] = f.environment.files;
    const path = join(f.root, managed!.path);
    await rm(join(f.root, userDeleted!.path));
    const signal = new AbortController().signal;
    await reloadSeededEnvironment(f.scope, f.state, undefined, signal);
    await expect(readFile(path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    await f.seed();
    const files = [managed!, { ...userDeleted!, content: "VALUE=synthetic-readded\n" }];
    await expect(reloadSeededEnvironment(f.scope, f.state, { ...f.environment, files }, signal)).resolves.toBe(1);
    expect((await readFile(path, "utf8")) === files[0]!.content).toBe(true);
    await expect(stat(join(f.root, userDeleted!.path))).rejects.toMatchObject({ code: "ENOENT" });
    await rm(path);
    const updated = [{ ...managed!, content: "VALUE=synthetic-next\n" }];
    await expect(reloadSeededEnvironment(f.scope, f.state, { ...f.environment, files: updated }, signal)).resolves.toBe(1);
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("keeps an editor draft when a guarded save overlaps publication", async () => {
    const f = await fixture(); await f.seed();
    const [file, other] = f.environment.files;
    const updated = { ...file!, content: "VALUE=synthetic-cloud-update\n" };
    const draft = "VALUE=synthetic-editor-draft\n";
    let publishing!: () => void, resume!: () => void;
    const publishingStarted = new Promise<void>(resolve => { publishing = resolve; });
    const publishAllowed = new Promise<void>(resolve => { resume = resolve; });
    const realLink = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).link;
    vi.mocked(link).mockImplementation(async (from, to) => {
      if (String(from).includes("/reload-") && String(to).endsWith(`/${updated.path}`)) {
        publishing();
        await publishAllowed;
      }
      await realLink(from, to);
    });
    const refresh = reloadSeededEnvironment(f.scope, f.state, { ...f.environment, files: [updated, other!] }, new AbortController().signal);
    try {
      await Promise.race([publishingStarted, refresh]);
      const editor = new FileService(f.scope);
      const params = { workspaceId: f.scope.workspace.id, path: updated.path, content: draft };
      const save = await editor.handle("file.write", { ...params, expectedContent: file!.content });
      resume();
      await expect(refresh).resolves.toBe(0);
      expect(save).toMatchObject({ kind: "error", error: expect.stringContaining("your draft is still available") });
      expect(await readFile(join(f.root, updated.path), "utf8")).toBe(updated.content);
      await expect(editor.handle("file.write", { ...params, expectedContent: updated.content })).resolves.toMatchObject({ kind: "success" });
      expect(await readFile(join(f.root, updated.path), "utf8")).toBe(draft);
    } finally {
      resume();
      await refresh.catch(() => {});
      vi.mocked(link).mockImplementation(realLink);
    }
  });
  it("retries refresh after a concurrent editor save leaves the seeded bytes intact", async () => {
    const f = await fixture(); await f.seed();
    const [file, other] = f.environment.files;
    const updated = { ...file!, content: "VALUE=synthetic-cloud-update\n" };
    const environment = { ...f.environment, files: [updated, other!] };
    const signal = new AbortController().signal;
    const realRename = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).rename;
    let editorPublishing!: () => void, resume!: () => void;
    const started = new Promise<void>(resolve => { editorPublishing = resolve; });
    const allowed = new Promise<void>(resolve => { resume = resolve; });
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (String(from).includes("/.zeros-write-") && String(to).endsWith(`/${updated.path}`)) {
        editorPublishing();
        await allowed;
      }
      await realRename(from, to);
    });
    const save = new FileService(f.scope).handle("file.write", {
      workspaceId: f.scope.workspace.id, path: updated.path, content: file!.content, expectedContent: file!.content,
    });
    try {
      await Promise.race([started, save]);
      await expect(reloadSeededEnvironment(f.scope, f.state, environment, signal)).rejects.toThrow("A file save is in progress");
      resume();
      await expect(save).resolves.toMatchObject({ kind: "success" });
      await expect(reloadSeededEnvironment(f.scope, f.state, environment, signal)).resolves.toBe(0);
      expect(await readFile(join(f.root, updated.path), "utf8")).toBe(updated.content);
    } finally {
      resume();
      await save.catch(() => {});
      vi.mocked(rename).mockImplementation(realRename);
    }
  });

  it("accepts the same guarded edit from two Files clients while publishing it once", async () => {
    const f = await fixture(); await f.seed();
    const file = f.environment.files[0]!;
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let entered!: () => void, resume!: () => void;
    const firstRename = new Promise<void>(resolve => { entered = resolve; });
    const allowed = new Promise<void>(resolve => { resume = resolve; });
    let publications = 0;
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (String(from).includes("/.zeros-write-")) {
        publications++;
        entered();
        await allowed;
      }
      await actual.rename(from, to);
    });
    const save = () => new FileService(f.scope).handle("file.write", {
      path: file.path, expectedContent: file.content, content: "VALUE=synthetic-shared-edit\n",
    });
    const first = save();
    let second: Promise<unknown> | undefined;
    try {
      await Promise.race([firstRename, first]);
      second = save();
      await Promise.race([second, vi.waitFor(async () => {
        expect((await actual.readdir(f.root)).filter(name => name.startsWith(".zeros-write-"))).toHaveLength(2);
      })]);
      resume();
      for (const result of await Promise.all([first, second])) expect(result).toMatchObject({ kind: "success" });
      expect(publications).toBe(1);
      expect(await readFile(join(f.root, file.path), "utf8")).toBe("VALUE=synthetic-shared-edit\n");
    } finally {
      resume();
      await Promise.allSettled(second ? [first, second] : [first]);
      vi.mocked(rename).mockImplementation(actual.rename);
    }
  });

  it("keeps a Files save when it creates the path during the initial seed", async () => {
    const f = await fixture(), file = f.environment.files[0]!;
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let entered!: () => void, resume!: () => void;
    const pendingLink = new Promise<void>(resolve => { entered = resolve; });
    const allowed = new Promise<void>(resolve => { resume = resolve; });
    vi.mocked(link).mockImplementation(async (from, to) => {
      if (String(to).endsWith(`/${file.path}`)) {
        entered();
        await allowed;
      }
      await actual.link(from, to);
    });
    const seed = f.seed();
    try {
      await Promise.race([pendingLink, seed]);
      await expect(new FileService(f.scope).handle("file.write", {
        path: file.path, content: "VALUE=synthetic-user-created\n",
      })).resolves.toMatchObject({ kind: "success" });
      resume();
      await expect(seed).rejects.toMatchObject({ code: "cloud_environment_path_conflict" });
      expect(await readFile(join(f.root, file.path), "utf8")).toBe("VALUE=synthetic-user-created\n");
    } finally {
      resume();
      await seed.catch(() => {});
      vi.mocked(link).mockImplementation(actual.link);
    }
  });

  it.each(["write", "rename"] as const)("preserves a shell %s at the publication boundary", async method => {
    const f = await fixture();
    await f.seed();
    const [file, other] = f.environment.files;
    const updated = { ...file!, content: "VALUE=settings-update\n" };
    const path = join(f.root, updated.path), draft = "VALUE=shell-edit\n";
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let edited = false;
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (!edited && [from, to].some(entry => String(entry).endsWith(`/${updated.path}`))) {
        edited = true;
        if (method === "write") await writeFile(path, draft);
        else {
          await writeFile(path + ".new", draft);
          await actual.rename(path + ".new", path);
        }
      }
      await actual.rename(from, to);
    });
    try {
      const kept = await reloadSeededEnvironment(f.scope, f.state, { ...f.environment, files: [updated, other!] }, new AbortController().signal);
      expect(edited).toBe(true);
      expect(await readFile(path, "utf8")).toBe(draft);
      expect(kept).toBe(1);
    } finally { vi.mocked(rename).mockImplementation(actual.rename); }
  });

  it.each([false, true])("preserves a write through an open shell descriptor before the staged link (interrupted=%s)", async interrupted => {
    const f = await fixture(); await f.seed();
    const [file, other] = f.environment.files;
    const path = join(f.root, file!.path), draft = "VALUE=shell-fd\n";
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const shell = await actual.open(path, "r+");
    const settings = { ...f.environment, files: [{ ...file!, content: "VALUE=settings-update\n" }, other!] };
    const reload = () => reloadSeededEnvironment(f.scope, f.state, settings, new AbortController().signal);
    if (interrupted) vi.mocked(rename).mockImplementation(async (from, to) => {
      if (String(to).endsWith("-displaced")) throw new Error("interrupted during rollback");
      await actual.rename(from, to);
    });
    let edited = false;
    vi.mocked(link).mockImplementation(async (from, to) => {
      if (!edited && String(from).includes("/reload-") && String(to).endsWith("/" + file!.path)) {
        edited = true;
        await shell.truncate();
        await shell.writeFile(draft);
        await actual.link(from, to);
        return;
      }
      await actual.link(from, to);
    });
    try {
      if (interrupted) await expect(reload()).rejects.toThrow("interrupted during rollback");
      else expect(await reload()).toBe(1);
      expect(edited).toBe(true);
    } finally { await shell.close(); vi.mocked(link).mockImplementation(actual.link); vi.mocked(rename).mockImplementation(actual.rename); }
    expect(await reload()).toBe(1);
    expect(await readFile(path, "utf8")).toBe(draft);
  });

  it("leaves a later shell write on its already-detached descriptor", async () => {
    const f = await fixture(); await f.seed();
    const [file, other] = f.environment.files;
    const path = join(f.root, file!.path);
    const shell = await open(path, "r+");
    try {
      const updated = { ...file!, content: "VALUE=settings-update\n" };
      expect(await reloadSeededEnvironment(f.scope, f.state, { ...f.environment, files: [updated, other!] }, new AbortController().signal)).toBe(0);
      expect((await shell.stat()).nlink).toBe(0);
      await shell.writeFile("VALUE=late-shell-write\n");
      const published = await new FileService(f.scope).handle("file.read", { path: updated.path });
      expect(published).toMatchObject({ kind: "text", content: updated.content });
    } finally { await shell.close(); }
  });

  it("preserves an existing managed file's mode during refresh", async () => {
    const f = await fixture(); await f.seed();
    const [file, other] = f.environment.files;
    const updated = { ...file!, content: "VALUE=synthetic-cloud-update\n" };
    const path = join(f.root, updated.path);
    await chmod(path, 0o640);
    await expect(reloadSeededEnvironment(f.scope, f.state, { ...f.environment, files: [updated, other!] },
      new AbortController().signal)).resolves.toBe(0);
    expect(await readFile(path, "utf8")).toBe(updated.content);
    expect((await stat(path)).mode & 0o777).toBe(0o640);
  });
  it.each([false, true])("recovers a managed rewrite interrupted around publication (published=%s)", async published => {
    const f = await fixture(); await f.seed();
    const [file, other] = f.environment.files;
    const path = join(f.root, file!.path);
    const change = (content: string) => ({ ...f.environment, files: [{ ...file!, content }, other!] });
    const updated = "VALUE=synthetic-short\n";
    const signal = new AbortController().signal;
    const realLink = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).link;
    vi.mocked(link).mockImplementation(async (from, to) => {
      if (!String(from).includes("/reload-") || String(from).endsWith("-previous") || !String(to).endsWith(`/${file!.path}`)) return realLink(from, to);
      if (published) await realLink(from, to);
      throw new Error("Interrupted managed file publication");
    });
    try {
      await expect(reloadSeededEnvironment(f.scope, f.state, change(updated), signal)).rejects.toThrow("Interrupted managed file publication");
      expect(await readFile(path, "utf8")).toBe(published ? updated : file!.content);
    } finally { vi.mocked(link).mockImplementation(realLink); }
    const next = "VALUE=synthetic-latest\n";
    await expect(reloadSeededEnvironment(f.scope, f.state, change(next), signal)).resolves.toBe(0);
    expect(await readFile(path, "utf8")).toBe(next);
  });
  it("recovers a Settings removal interrupted after moving the file", async () => {
    const f = await fixture();
    await f.seed();
    const [file] = f.environment.files;
    const path = join(f.root, file!.path);
    const signal = new AbortController().signal;
    const realRename = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).rename;
    vi.mocked(rename).mockImplementation(async (from, to) => {
      await realRename(from, to);
      if (String(from).endsWith(`/${file!.path}`)) throw new Error("Interrupted managed file removal");
    });
    try {
      await expect(reloadSeededEnvironment(f.scope, f.state, undefined, signal)).rejects.toThrow("Interrupted managed file removal");
      await expect(readFile(path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    } finally { vi.mocked(rename).mockImplementation(realRename); }
    await expect(reloadSeededEnvironment(f.scope, f.state, f.environment, signal)).resolves.toBe(0);
    expect((await readFile(path, "utf8")) === file!.content).toBe(true);
  });
  it.each(["tracked", "visible", "existing", "symlink", "nested-owner"])("refuses %s paths before publishing any seed", async kind => {
    const f = await fixture();
    if (kind === "tracked") { await writeFile(join(f.root, ".env.local"), "tracked"); await f.git("add", "-f", ".env.local"); await rm(join(f.root, ".env.local")); }
    if (kind === "visible") await writeFile(join(f.root, ".gitignore"), "/.env*\n");
    if (kind === "existing") await writeFile(join(f.root, ".env.local"), "existing");
    if (kind === "symlink") { await mkdir(join(f.root, "elsewhere")); await symlink(join(f.root, "elsewhere"), join(f.root, "private-env")); }
    if (kind === "nested-owner") { await mkdir(join(f.root, "private-env", ".git"), { recursive: true }); }
    const code = kind === "tracked" ? "cloud_environment_path_untracked_required" : kind === "visible" ? "cloud_environment_path_ignored_required" : "cloud_environment_path_conflict";
    await expect(f.seed()).rejects.toMatchObject({ code });
    if (kind === "existing") expect(await readFile(join(f.root, ".env.local"), "utf8")).toBe("existing");
    else await expect(stat(join(f.root, ".env.local"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("retains an external Git lock and retries without publishing or changing the index", async () => {
    const f = await fixture(), lock = join(f.root, ".git/index.lock");
    await writeFile(lock, "another-writer");
    await expect(f.seed()).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(lock, "utf8")).toBe("another-writer");
    await expect(stat(join(f.root, ".env.local"))).rejects.toMatchObject({ code: "ENOENT" });
    await rm(lock); await f.seed(); expect((await f.journal()).complete).toBe(true);
  });
  it("reclaims an interrupted worker's Git lock and preserves the same proof for a live worker", async () => {
    const f = await fixture();
    await f.seed();
    const lock = join(f.root, ".git/index.lock");
    const acquire = async (pid: number) => {
      const directory = join(f.root, ".git", `zeros-environment-${pid}-test00`);
      await mkdir(directory);
      const proof = join(directory, "lock");
      await writeFile(proof, "", { mode: 0o600 });
      await link(proof, lock);
      return directory;
    };
    const signal = new AbortController().signal;
    const active = await acquire(process.pid);
    await expect(reloadSeededEnvironment(f.scope, f.state, undefined, signal)).rejects.toMatchObject({ code: "EEXIST" });
    expect((await stat(lock)).nlink).toBe(2);
    await rm(lock);
    await rm(active, { recursive: true });
    const exited = spawnSync(process.execPath, ["-e", ""]).pid;
    const orphan = await acquire(exited);
    await expect(reloadSeededEnvironment(f.scope, f.state, undefined, signal)).resolves.toBe(0);
    await expect(stat(lock)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(orphan)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("retires a completed seed's private alias after a crash before cleanup", async () => {
    const f = await fixture(), env = { ...f.environment, files: [f.environment.files[0]!] };
    const directory = join(f.state, "environment-seed"); await mkdir(directory);
    const alias = randomUUID(), staged = join(directory, alias), target = join(f.root, ".env.local");
    await writeFile(staged, env.files[0]!.content, { mode: 0o600 });
    const info = await stat(staged); await link(staged, target);
    await writeFile(join(directory, "manifest.json"), JSON.stringify({ version: 1, workspace: f.scope.key, versionId: env.versionId, repositoryId: env.repositoryId,
      complete: false, files: [{ path: ".env.local", alias, dev: info.dev, ino: info.ino, phase: "complete" }] }));
    await f.seed(env);
    expect((await stat(target)).nlink).toBe(1);
    await expect(stat(staged)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await f.journal()).complete).toBe(true);
  });
  it.each(["preparing", "prepared", "publishing", "deleted-after-publish", "replaced-after-publish"])("recovers only provable publication after %s interruption", async phase => {
    const f = await fixture(), env = { ...f.environment, files: [f.environment.files[0]!] };
    const directory = join(f.state, "environment-seed"); await mkdir(directory);
    const alias = randomUUID(), staged = join(directory, alias);
    await writeFile(staged, phase === "preparing" ? "partial" : env.files[0]!.content, { mode: 0o600 });
    const info = await stat(staged);
    if (phase === "publishing") await link(staged, join(f.root, ".env.local"));
    if (phase === "replaced-after-publish") await writeFile(join(f.root, ".env.local"), "replacement");
    await writeFile(join(directory, "manifest.json"), JSON.stringify({ version: 1, workspace: f.scope.key, versionId: env.versionId, repositoryId: env.repositoryId,
      complete: false, files: [{ path: ".env.local", alias, dev: info.dev, ino: info.ino, phase: phase.includes("after-publish") ? "publishing" : phase }] }));
    if (phase.includes("after-publish")) {
      await expect(f.seed(env)).rejects.toMatchObject({ code: phase === "deleted-after-publish" ? "cloud_environment_seed_uncertain" : "cloud_environment_path_conflict" });
      if (phase === "deleted-after-publish") await expect(stat(join(f.root, ".env.local"))).rejects.toMatchObject({ code: "ENOENT" });
      else expect(await readFile(join(f.root, ".env.local"), "utf8")).toBe("replacement");
    } else {
      await f.seed(env); expect((await f.journal()).complete).toBe(true);
      expect(await readFile(join(f.root, ".env.local"), "utf8") === env.files[0]!.content).toBe(true);
    }
  });
});

describe("seed proof v2: content digests, not inodes", () => {
  const digest = (content: string) => createHash("sha256").update(content).digest("hex");
  it("records the exact bytes' SHA-256 for each seeded target, and no value", async () => {
    const f = await fixture(); await f.seed();
    const journal = await f.journal();
    expect(journal.version).toBe(2);
    expect(journal.files.map((file: { path: string; sha256: string }) => [file.path, file.sha256])).toEqual(f.environment.files.map(file => [file.path, digest(file.content)]));
  });
  it("upgrades a complete version-1 journal from the configured content, leaving the files on disk as they are", async () => {
    const f = await fixture(); await f.seed();
    const path = join(f.state, "environment-seed", "manifest.json"), journal = await f.journal();
    await writeFile(path, JSON.stringify({ ...journal, version: 1, files: journal.files.map(({ sha256: _digest, ...file }: Record<string, unknown>) => file) }));
    await writeFile(join(f.root, ".env.local"), "VALUE=edited-by-a-person\n");
    await f.seed();
    const upgraded = await f.journal();
    expect(upgraded.version).toBe(2);
    expect(upgraded.files[0].sha256).toBe(digest(f.environment.files[0]!.content));
    expect(await readFile(join(f.root, ".env.local"), "utf8")).toBe("VALUE=edited-by-a-person\n");
  });
});
