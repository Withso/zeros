import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ATTACHMENT_CHUNK_BYTES,
  MAX_ATTACHMENT_BYTES,
} from "@zeros/protocol/attachment-policy";
import {
  transferContextAttachment,
  resetAttachmentTransfersForTests,
} from "../attachment-transfer";
import { excludeLocalGitPath } from "../../git/local-path-exclude";
import { assertContextDirectory } from "../context-paths";

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "zeros-transfer-test-"));
});
afterEach(async () => {
  await resetAttachmentTransfersForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});
const args = () => ({
  attachmentId: "att-1",
  uploadId: "upload-1",
  filename: "events.jsonl",
  mimeType: "application/jsonl",
});

describe("attachment chunk transfer", () => {
  it.each([".context/attachments", ".context/shared/attachments"])(
    "uses the saved filename when the display name differs from a %s record",
    async (folder) => {
      const diskPath = `${folder}/att-1/legacy.jsonl`;
      await fs.mkdir(path.dirname(path.join(root, diskPath)), { recursive: true });
      await fs.writeFile(path.join(root, diskPath), "expected");
      expect((await transferContextAttachment(root, { ...args(), base64: "", resolve: true, diskPath })).relativePath).toBe(diskPath);
    },
  );
  it("resolves a pre-graph chat-folder path by the record's id, not the chat folder", async () => {
    const staged = await transferContextAttachment(root, { ...args(), uploadId: undefined, base64: Buffer.from("record").toString("base64") });
    expect(staged.relativePath).toBe(".context/attachments/att-1/events.jsonl");
    const chatPath = ".context/attachments/chat-9/events.jsonl";
    await fs.mkdir(path.dirname(path.join(root, chatPath)), { recursive: true });
    await fs.writeFile(path.join(root, chatPath), "chat-era bytes");
    const resolved = await transferContextAttachment(root, { ...args(), base64: "", resolve: true, diskPath: chatPath });
    expect(resolved.relativePath).toBe(staged.relativePath);
  });
  it.each([".context/local", ".context/shared", ".context-graph/local", ".context-graph/shared"])(
    "honors a saved %s path when another scope contains the same id",
    async (scope) => {
      const local = await transferContextAttachment(root, { ...args(), uploadId: undefined, base64: Buffer.from("other").toString("base64") });
      const diskPath = `${scope}/attachments/att-1/events.jsonl`;
      await fs.mkdir(path.dirname(path.join(root, diskPath)), { recursive: true });
      await fs.writeFile(path.join(root, diskPath), "expected");
      const resolved = await transferContextAttachment(root, { ...args(), base64: "", resolve: true, diskPath });
      expect(resolved.relativePath).toBe(diskPath);
      expect(resolved.bytes).toBe(8);
      await expect(transferContextAttachment(root, { ...args(), base64: "", resolve: true })).rejects.toThrow(/ambiguous/i);
      await fs.rm(local.absolutePath);
      expect((await transferContextAttachment(root, { ...args(), base64: "", resolve: true, diskPath: local.relativePath })).relativePath).toBe(diskPath);
    },
  );

  it.each(["../private.txt", ".context/shared/attachments/other/events.jsonl", ".context/local/attachments/att-1/../events.jsonl"])(
    "rejects an invalid saved path %s rather than resolving another record",
    async (diskPath) => {
      await transferContextAttachment(root, { ...args(), uploadId: undefined, base64: "YQ==" });
      await expect(transferContextAttachment(root, { ...args(), base64: "", resolve: true, diskPath })).rejects.toThrow(/path/i);
    },
  );

  it("keeps pending chunks outside a repo-valued TMPDIR and cleans them on abort", async () => {
    const privateData = await fs.mkdtemp(path.join(os.tmpdir(), "zeros-transfer-private-"));
    vi.stubEnv("ZEROS_DATA_DIR", privateData);
    vi.spyOn(os, "tmpdir").mockReturnValue(root);
    try {
      const pending = await transferContextAttachment(root, {
        ...args(), base64: "YWJj", offset: 0, totalBytes: 6,
      });
      expect(pending.pending).toBe(true);
      expect(await fs.readdir(root)).toEqual([]);
      const privateEntries = await fs.readdir(privateData);
      expect(privateEntries.filter((entry) => entry.startsWith("zeros-attachment-"))).toHaveLength(1);
      expect(privateEntries).toContain("attachment-temporaries");
      await transferContextAttachment(root, { ...args(), base64: "", abort: true });
      expect(await fs.readdir(privateData)).toEqual(["attachment-temporaries"]);
      expect(await fs.readdir(path.join(privateData, "attachment-temporaries"))).toEqual([]);
      expect(await fs.readdir(root)).toEqual([]);
    } finally {
      await resetAttachmentTransfersForTests();
      await fs.rm(privateData, { recursive: true, force: true });
    }
  });

  it("publishes only the complete file and resolves the current scope without reading its contents", async () => {
    const first = await transferContextAttachment(root, {
      ...args(),
      base64: Buffer.from("abc").toString("base64"),
      offset: 0,
      totalBytes: 6,
    });
    expect(first.pending).toBe(true);
    await expect(
      transferContextAttachment(root, { ...args(), base64: "", resolve: true }),
    ).rejects.toThrow(/not available/);
    const final = await transferContextAttachment(root, {
      ...args(),
      base64: Buffer.from("def").toString("base64"),
      offset: 3,
      totalBytes: 6,
    });
    expect(final.pending).toBeUndefined();
    expect(await fs.readFile(final.absolutePath, "utf8")).toBe("abcdef");
    expect(final.relativePath).toBe(".context/attachments/att-1/events.jsonl");
    // A record a retired share action moved still resolves by its id.
    await fs.mkdir(path.join(root, ".context/shared/attachments"), { recursive: true });
    await fs.rename(
      path.join(root, ".context/attachments/att-1"),
      path.join(root, ".context/shared/attachments/att-1"),
    );
    const resolved = await transferContextAttachment(root, {
      ...args(),
      base64: "",
      resolve: true,
    });
    expect(resolved.relativePath).toContain(
      "shared/attachments/att-1/events.jsonl",
    );
    expect(resolved.bytes).toBe(6);
  });

  it("streams files beyond the old 5 MiB cap in bounded chunks", async () => {
    const bytes = Buffer.alloc(ATTACHMENT_CHUNK_BYTES, 42);
    let result;
    for (let offset = 0; offset < bytes.length * 6; offset += bytes.length) {
      result = await transferContextAttachment(root, {
        ...args(),
        base64: bytes.toString("base64"),
        offset,
        totalBytes: bytes.length * 6,
      });
    }
    expect((await fs.stat(result!.absolutePath)).size).toBe(bytes.length * 6);
  });

  it("accepts a declared 500 MB file but refuses one byte more before allocating an upload", async () => {
    expect(
      (
        await transferContextAttachment(root, {
          ...args(),
          base64: "YQ==",
          offset: 0,
          totalBytes: MAX_ATTACHMENT_BYTES,
        })
      ).pending,
    ).toBe(true);
    await expect(
      transferContextAttachment(root, {
        ...args(),
        uploadId: "other",
        base64: "YQ==",
        offset: 0,
        totalBytes: MAX_ATTACHMENT_BYTES + 1,
      }),
    ).rejects.toThrow(/500 MB/);
  });

  it("checks order, ownership, metadata and encoded chunk size", async () => {
    await transferContextAttachment(root, {
      ...args(),
      base64: "YQ==",
      offset: 0,
      totalBytes: 2,
    });
    await expect(
      transferContextAttachment(root, {
        ...args(),
        base64: "Yg==",
        offset: 0,
        totalBytes: 2,
      }),
    ).rejects.toThrow(/offset/);
    await expect(
      transferContextAttachment(root, {
        ...args(),
        attachmentId: "att-other",
        base64: "Yg==",
        offset: 1,
        totalBytes: 2,
      }),
    ).rejects.toThrow(/metadata/);
    await expect(
      transferContextAttachment(root, {
        ...args(),
        uploadId: "too-big",
        base64: "A".repeat(ATTACHMENT_CHUNK_BYTES * 2),
        offset: 0,
        totalBytes: MAX_ATTACHMENT_BYTES,
      }),
    ).rejects.toThrow(/chunk/);
  });

  it.each(["report.zip", "installer.apk", "disk.dmg", "app.exe"])(
    "refuses %s at the engine boundary",
    async (filename) => {
      await expect(
        transferContextAttachment(root, {
          ...args(),
          filename,
          base64: "YQ==",
          offset: 0,
          totalBytes: 1,
        }),
      ).rejects.toThrow(/aren't supported/);
    },
  );

  it("aborts an incomplete transfer without publishing a graph record", async () => {
    await transferContextAttachment(root, {
      ...args(),
      base64: "YQ==",
      offset: 0,
      totalBytes: 2,
    });
    await transferContextAttachment(root, {
      ...args(),
      base64: "",
      abort: true,
    });
    await expect(
      transferContextAttachment(root, {
        ...args(),
        base64: "Yg==",
        offset: 1,
        totalBytes: 2,
      }),
    ).rejects.toThrow(/not found/);
  });

  it("accepts empty files and refuses symlinked graph directories", async () => {
    const result = await transferContextAttachment(root, {
      ...args(),
      base64: "",
      offset: 0,
      totalBytes: 0,
    });
    expect((await fs.stat(result.absolutePath)).size).toBe(0);
    await fs.rm(path.join(root, ".context"), { recursive: true });
    await fs.symlink(os.tmpdir(), path.join(root, ".context"));
    await expect(
      transferContextAttachment(root, {
        ...args(),
        uploadId: "second",
        base64: "YQ==",
        offset: 0,
        totalBytes: 1,
      }),
    ).rejects.toThrow();
  });

  it("excludes a managed handoff without hiding intentional or tracked context files", async () => {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, encoding: "utf8" });
    git("init", "--quiet");
    git("config", "user.name", "Zeros Test");
    git("config", "user.email", "zeros-test@example.invalid");
    const excludeFile = path.join(root, ".git", "info", "exclude");
    await fs.writeFile(excludeFile, "# preserve existing rules\n/keep-me.txt\n");

    const trackedPath = ".context/attachments/tracked/untitled-chat.handoff.txt";
    await fs.mkdir(path.dirname(path.join(root, trackedPath)), { recursive: true });
    await fs.writeFile(path.join(root, trackedPath), "tracked before");
    git("add", trackedPath);
    git("commit", "--quiet", "-m", "test fixture");
    await fs.writeFile(path.join(root, trackedPath), "tracked after");

    const handoff = await transferContextAttachment(
      root,
      {
        ...args(),
        attachmentId: "managed-handoff-1",
        uploadId: undefined,
        filename: "untitled-chat.handoff.txt",
        mimeType: "text/plain",
        base64: Buffer.from("managed test attachment").toString("base64"),
        managedHandoff: true,
      },
      { allowNativeSource: true, allowLocalGitExclude: true },
    );
    await transferContextAttachment(
      root,
      {
        ...args(),
        attachmentId: "intentional-file-1",
        uploadId: undefined,
        filename: "notes.txt",
        mimeType: "text/plain",
        base64: Buffer.from("intentional test file").toString("base64"),
      },
      { allowNativeSource: true },
    );
    const concurrentHandoffs = await Promise.all(["managed-handoff-2", "managed-handoff-3"].map((attachmentId) =>
      transferContextAttachment(
        root,
        {
          ...args(),
          attachmentId,
          uploadId: undefined,
          filename: "untitled-chat.handoff.txt",
          mimeType: "text/plain",
          base64: Buffer.from("concurrent test attachment").toString("base64"),
          managedHandoff: true,
        },
        { allowLocalGitExclude: true },
      ),
    ));
    await transferContextAttachment(
      root,
      {
        ...args(),
        attachmentId: "managed-handoff-1",
        uploadId: undefined,
        filename: "untitled-chat.handoff.txt",
        mimeType: "text/plain",
        base64: Buffer.from("managed test attachment").toString("base64"),
        managedHandoff: true,
      },
      { allowLocalGitExclude: true },
    );
    const cloudHandoff = await transferContextAttachment(
      root,
      {
        ...args(),
        attachmentId: "cloud-managed-handoff-1",
        uploadId: undefined,
        filename: "untitled-chat.handoff.txt",
        mimeType: "text/plain",
        base64: Buffer.from("cloud test attachment").toString("base64"),
        managedHandoff: true,
      },
    );

    const status = git("status", "--short", "--untracked-files=all");
    expect(status).not.toContain(handoff.relativePath);
    expect(status).toContain(".context/attachments/intentional-file-1/notes.txt");
    expect(status).toContain(trackedPath);
    expect(status).toContain(cloudHandoff.relativePath);
    for (const concurrentHandoff of concurrentHandoffs)
      expect(status).not.toContain(concurrentHandoff.relativePath);
    const exclusions = await fs.readFile(excludeFile, "utf8");
    expect(exclusions).toContain("# preserve existing rules\n/keep-me.txt\n");
    expect(exclusions.split("\n").filter((line) => line === `/${handoff.relativePath}`)).toHaveLength(1);
  });

  it("keeps Git metacharacters literal in local handoff exclusions", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
    git("init", "--quiet");
    const workspace = path.join(root, "folder[1]");
    const lookalike = path.join(root, "folder1", ".context/attachments/same/untitled-chat.handoff.txt");
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(path.dirname(lookalike), { recursive: true });
    await fs.writeFile(lookalike, "intentional lookalike");
    const handoff = await transferContextAttachment(
      workspace,
      {
        ...args(),
        attachmentId: "same",
        uploadId: undefined,
        filename: "untitled-chat.handoff.txt",
        mimeType: "text/plain",
        base64: Buffer.from("managed test attachment").toString("base64"),
        managedHandoff: true,
      },
      { allowLocalGitExclude: true },
    );

    const status = git("status", "--short", "--untracked-files=all");
    expect(status).toContain(path.relative(root, lookalike));
    expect(status).not.toContain(path.join("folder[1]", handoff.relativePath));
  });

  it.each(["read-only", "symlinked"] as const)(
    "keeps managed handoffs ignored when Git's local excludes are %s",
    async (excludeMode) => {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
      git("init", "--quiet");
      const excludeFile = path.join(root, ".git", "info", "exclude");
      let sentinelDirectory: string | undefined;
      if (excludeMode === "read-only") {
        await fs.writeFile(excludeFile, "# existing rules\n");
        await fs.chmod(excludeFile, 0o444);
      } else {
        sentinelDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "zeros-exclude-sentinel-"));
        const sentinel = path.join(sentinelDirectory, "exclude");
        await fs.writeFile(sentinel, "# do not follow this symlink\n");
        await fs.unlink(excludeFile);
        await fs.symlink(sentinel, excludeFile);
      }

      try {
        const handoff = await transferContextAttachment(
          root,
          {
            ...args(),
            attachmentId: `managed-exclude-${excludeMode}`,
            uploadId: undefined,
            filename: "untitled-chat.handoff.txt",
            mimeType: "text/plain",
            base64: Buffer.from("managed test attachment").toString("base64"),
            managedHandoff: true,
          },
          { allowLocalGitExclude: true },
        );
        const resolved = await transferContextAttachment(root, {
          ...args(),
          attachmentId: `managed-exclude-${excludeMode}`,
          uploadId: undefined,
          filename: "untitled-chat.handoff.txt",
          mimeType: "text/plain",
          base64: "",
          managedHandoff: true,
          resolve: true,
          diskPath: handoff.relativePath,
        }, { allowLocalGitExclude: true });
        const status = git("status", "--short", "--untracked-files=all");
        const ignorePath = `${path.posix.dirname(handoff.relativePath)}/.gitignore`;
        expect(resolved.relativePath).toBe(handoff.relativePath);
        expect(status).not.toContain(handoff.relativePath);
        expect(status).not.toContain(ignorePath);
        if (sentinelDirectory) {
          expect(await fs.readFile(path.join(sentinelDirectory, "exclude"), "utf8"))
            .toBe("# do not follow this symlink\n");
        }
      } finally {
        if (sentinelDirectory) await fs.rm(sentinelDirectory, { recursive: true, force: true });
      }
    },
  );

  it("keeps managed handoffs ignored when a repository .gitignore re-includes them", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
    git("init", "--quiet");
    git("config", "user.name", "Zeros Test");
    git("config", "user.email", "zeros-test@example.invalid");
    await fs.writeFile(
      path.join(root, ".gitignore"),
      ".context/attachments/*/untitled-chat.handoff.txt\n!.context/attachments/*/untitled-chat.handoff.txt\n",
    );
    git("add", ".gitignore");
    git("commit", "--quiet", "-m", "test fixture");

    const handoff = await transferContextAttachment(
      root,
      {
        ...args(),
        attachmentId: "managed-negation",
        uploadId: undefined,
        filename: "untitled-chat.handoff.txt",
        mimeType: "text/plain",
        base64: Buffer.from("managed test attachment").toString("base64"),
        managedHandoff: true,
      },
      { allowLocalGitExclude: true },
    );
    const intentionalFile = path.join(path.posix.dirname(handoff.relativePath), "notes.txt");
    await fs.writeFile(path.join(root, intentionalFile), "intentional test file");

    const status = git("status", "--short", "--untracked-files=all");
    expect(status).not.toContain(handoff.relativePath);
    expect(status).not.toContain(`${path.posix.dirname(handoff.relativePath)}/.gitignore`);
    expect(status).toContain(intentionalFile);
    expect(() => git("add", "--", handoff.relativePath)).toThrow();
  });

  it("does not write fallback exclusions through a replaced attachment directory", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
    git("init", "--quiet");
    const repositoryRoot = git("rev-parse", "--show-toplevel").trim();
    const relativeDirectory = ".context/attachments/managed-race";
    const attachmentDirectory = path.join(repositoryRoot, relativeDirectory);
    await fs.mkdir(attachmentDirectory, { recursive: true });
    await assertContextDirectory(attachmentDirectory, repositoryRoot);

    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "zeros-exclude-race-"));
    const movedDirectory = path.join(outside, "attachments");
    try {
      await fs.rename(attachmentDirectory, movedDirectory);
      await fs.symlink(movedDirectory, attachmentDirectory);
      const excludeFile = path.join(repositoryRoot, ".git", "info", "exclude");
      await fs.unlink(excludeFile);
      await fs.symlink(path.join(outside, "exclude-target"), excludeFile);
      expect(() => excludeLocalGitPath(
        repositoryRoot,
        `${relativeDirectory}/untitled-chat.handoff.txt`,
      )).toThrow();
      await expect(fs.access(path.join(movedDirectory, ".gitignore"))).rejects.toThrow();
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it("uses Git's local excludes in a linked worktree", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
    git("init", "--quiet");
    git("config", "user.name", "Zeros Test");
    git("config", "user.email", "zeros-test@example.invalid");
    await fs.writeFile(path.join(root, "tracked.txt"), "tracked");
    git("add", "tracked.txt");
    git("commit", "--quiet", "-m", "test fixture");
    const worktree = path.join(root, "linked-worktree");
    git("worktree", "add", "--quiet", "--detach", worktree, "HEAD");
    const handoff = await transferContextAttachment(
      worktree,
      {
        ...args(),
        attachmentId: "linked-handoff",
        uploadId: undefined,
        filename: "untitled-chat.handoff.txt",
        mimeType: "text/plain",
        base64: Buffer.from("managed test attachment").toString("base64"),
        managedHandoff: true,
      },
      { allowLocalGitExclude: true },
    );

    const status = execFileSync("git", ["status", "--short", "--untracked-files=all"], {
      cwd: worktree,
      encoding: "utf8",
    });
    expect(status).not.toContain(handoff.relativePath);
  });

  it("does not require Git to stage a managed handoff outside a repository", async () => {
    const handoff = await transferContextAttachment(
      root,
      {
        ...args(),
        attachmentId: "non-repository-handoff",
        uploadId: undefined,
        filename: "untitled-chat.handoff.txt",
        mimeType: "text/plain",
        base64: Buffer.from("managed test attachment").toString("base64"),
        managedHandoff: true,
      },
      { allowLocalGitExclude: true },
    );
    expect((await fs.stat(handoff.absolutePath)).isFile()).toBe(true);
  });

  it("does not inject Git exclusion lines from newline-containing workspace paths", async () => {
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    const excludeFile = path.join(root, ".git", "info", "exclude");
    await fs.writeFile(excludeFile, "# preserved\n");
    const workspace = path.join(root, "folder\n# injected");
    await fs.mkdir(workspace, { recursive: true });

    excludeLocalGitPath(workspace, ".context/attachments/managed/untitled-chat.handoff.txt");
    expect(() => excludeLocalGitPath(workspace, "\0# injected")).not.toThrow();

    expect(await fs.readFile(excludeFile, "utf8")).toBe("# preserved\n");
  });
});

it("excludes a handoff in a nested workspace under a linked parent", async () => {
  const repo = path.join(root, "repo");
  const alias = path.join(root, "alias");
  await fs.mkdir(path.join(repo, "sub"), { recursive: true });
  await fs.symlink(repo, alias, "dir");
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const file = ".context/attachments/managed/note.handoff.txt";
  excludeLocalGitPath(path.join(alias, "sub"), file);
  expect(await fs.readFile(path.join(repo, ".git/info/exclude"), "utf8")).toContain("/sub/" + file);
});
