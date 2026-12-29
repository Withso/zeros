import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SHA = /^[0-9a-f]{40}$/;
const MAX_NAMES = 100;
const unknown = { state: "unknown" } as const;

// Only accept conflict kinds whose unmerged paths Git does not invent or
// relocate. In particular, a file/directory collision can produce path~<sha>.
const pathPreserving = new Set([
  "Auto-merging", "CONFLICT (contents)", "CONFLICT (binary)", "CONFLICT (modify/delete)",
  "CONFLICT (rename/delete)", "CONFLICT (rename/rename)",
]);

function previewPaths(output: string, conflicts: boolean) {
  const fields = output.split("\0");
  if (fields.pop() !== "" || !SHA.test(fields[0] ?? "")) return null;
  const end = fields.indexOf("", 1);
  if (end < 1 || conflicts !== (end > 1)) return null;
  // With --messages -z, records after the empty separator contain a path
  // count, that many paths, a stable type and free text. Never parse prose.
  let sawConflict = false;
  for (let i = end + 1; i < fields.length;) {
    const count = Number(fields[i]);
    if (!Number.isSafeInteger(count) || count < 1 || i + count + 2 >= fields.length) return null;
    const type = fields[i + count + 1]!;
    if (!pathPreserving.has(type)) return null;
    if (type !== "Auto-merging") sawConflict = true;
    i += count + 3;
  }
  return conflicts === sawConflict ? [...new Set(fields.slice(1, end))] : null;
}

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
    // The command-line form of GIT_ATTR_SOURCE also fails closed on Git
    // versions that would silently ignore an unsupported environment variable.
    const { code, output } = await run([`--attr-source=${baseSha}`, "merge-tree", "--write-tree",
      "--name-only", "--messages", "-z", baseSha, headSha], true);
    const files = previewPaths(output, code === 1);
    if (!files || files.some(path => !path || path.length > 4096 ||
      /[\p{Cc}\\]/u.test(path) || path.split("/").some(part => !part || part === ".." || part === "."))) return unknown;
    return { state: code ? "conflicts" : "clean", baseSha, headSha, files: files.slice(0, MAX_NAMES), truncated: files.length > MAX_NAMES };
  } catch { return unknown; }
  finally { if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {}); }
}
