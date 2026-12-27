import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SHA = /^[0-9a-f]{40}$/;
const MAX_NAMES = 100;
const unknown = { state: "unknown" } as const;

// One private object store per preview. Only the selected repository's objects
// are inputs: no checkout config, hooks, refs, index, replace refs or lazy fetch.
export async function mergePreview(root: string, { baseSha, headSha }: Record<string, unknown>, budgetMs = 5000) {
  if (typeof baseSha !== "string" || typeof headSha !== "string" || !SHA.test(baseSha) || !SHA.test(headSha)) return unknown;
  const end = performance.now() + budgetMs;
  let directory: string | undefined;
  try {
    const objects = join(await realpath(root), ".git", "objects");
    if (objects.includes(":") || await realpath(objects) !== objects) return unknown;
    directory = await mkdtemp(join(tmpdir(), "zeros-preview-"));
    const cwd = directory;
    const run = (args: string[], conflicts = false) => new Promise<{ code: number; output: string }>((resolve, reject) => {
      const timeout = Math.ceil(end - performance.now());
      if (timeout <= 0) return reject(new Error("Preview expired"));
      execFile("git", args, {
        cwd, timeout, killSignal: "SIGKILL", maxBuffer: 512 * 1024, encoding: "buffer",
        env: { PATH: "/usr/bin:/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_ATTR_NOSYSTEM: "1", GIT_ALTERNATE_OBJECT_DIRECTORIES: objects, GIT_NO_LAZY_FETCH: "1" },
      }, (error, stdout, stderr) => {
        if ((error && !(conflicts && error.code === 1)) || stderr.length || performance.now() > end)
          return reject(new Error("Preview unavailable"));
        try { resolve({ code: error ? 1 : 0, output: new TextDecoder("utf-8", { fatal: true }).decode(stdout) }); }
        catch { reject(new Error("Unreadable paths")); }
      });
    });
    await run(["init", "--bare", "--quiet", "--template=", "."]);
    for (const sha of [baseSha, headSha]) if ((await run(["cat-file", "-t", sha])).output !== "commit\n") return unknown;
    const { code, output } = await run(["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", baseSha, headSha], true);
    const [tree, ...paths] = output.split("\0");
    if (!tree || !SHA.test(tree) || paths.pop() !== "") return unknown;
    const files = [...new Set(paths)];
    if ((code === 1) !== (files.length > 0) || files.some(path => !path || path.length > 4096 ||
      /[\p{Cc}\\]/u.test(path) || path.split("/").some(part => !part || part === ".." || part === "."))) return unknown;
    return { state: code ? "conflicts" : "clean", baseSha, headSha, files: files.slice(0, MAX_NAMES), truncated: files.length > MAX_NAMES };
  } catch { return unknown; }
  finally { if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {}); }
}
