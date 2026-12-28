// A Git LFS server and a repository that uses it, both on this computer.
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
export const hasGitLfs = (() => {
  try { execFileSync("git-lfs", ["version"], { stdio: "ignore" }); return true; } catch { return false; }
})();
export const picture = (size = 4_000) => Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), randomBytes(size)]);
export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export async function lfsServer() {
  const store = new Map<string, Buffer>();
  const at = { delay: 0, trickle: 0, down: 0, missing: new Set<string>(), signIn: "", seen: [] as string[], batches: 0, downloads: 0 };
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks), here = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    if (request.url!.endsWith("/objects/batch")) {
      at.batches += 1;
      const who = Buffer.from(request.headers.authorization?.split(" ")[1] ?? "", "base64").toString();
      at.seen.push(who);
      if (at.signIn && who !== at.signIn) return void response.writeHead(401, { "WWW-Authenticate": 'Basic realm="x"', "LFS-Authenticate": 'Basic realm="x"' }).end("{}");
      if (at.down) return void response.writeHead(at.down).end("{}");
      const { operation, objects } = JSON.parse(body.toString()) as { operation: string; objects: Array<{ oid: string; size: number }> };
      return void response.writeHead(200, { "content-type": "application/vnd.git-lfs+json" }).end(JSON.stringify({ transfer: "basic",
        objects: objects.map(object => at.missing.has(object.oid) ? { ...object, error: { code: 404, message: "Object does not exist" } }
          : { ...object, authenticated: true, actions: { [operation]: { href: `${here}/object/${object.oid}` } } }) }));
    }
    const oid = request.url!.split("/").pop()!;
    if (request.method === "PUT") { store.set(oid, body); return void response.writeHead(200).end(); }
    if (!request.url!.startsWith("/object/")) return void response.writeHead(404).end("{}");
    at.downloads += 1;
    await sleep(at.delay);
    const content = store.get(oid)!, part = at.trickle ? Math.ceil(content.length / 10) : content.length;
    response.writeHead(200, { "content-length": content.length });
    for (let from = 0; from < content.length; from += part) {
      response.write(content.subarray(from, from + part));
      await sleep(at.trickle / 10);
    }
    response.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { at, store, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/files`, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }) };
}

/** Someone's own checkout, whose Git has Git LFS, and a clone of it that Zeros made: no picture is there yet. */
export async function lfsRepository(url: string, rules: Record<string, string> = { ".gitattributes": "*.png filter=lfs diff=lfs merge=lfs -text\n" }) {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), "zeros-lfs-"))), home = path.join(folder, "home"), theirs = path.join(folder, "theirs"), ours = path.join(folder, "ours");
  await mkdir(home);
  await writeFile(path.join(home, ".gitconfig"), "[user]\n\tname = t\n\temail = t@example.test\n");
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, "xdg"), GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
  const lfs = ["process=git-lfs filter-process", "smudge=git-lfs smudge -- %f", "clean=git-lfs clean -- %f", "required=true"].flatMap(value => ["-c", `filter.lfs.${value}`]);
  const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, env })).stdout.trim();
  /** Commits files as someone with Git LFS and publishes them, to `also` too. */
  const also: string[] = [];
  const publish = async (files: Record<string, Buffer | string>) => {
    for (const [name, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(theirs, name)), { recursive: true });
      await writeFile(path.join(theirs, name), content);
    }
    await git(theirs, ...lfs, "add", "-A");
    await git(theirs, ...lfs, "commit", "-q", "-m", Object.keys(files).join(", "));
    await git(theirs, "-c", `lfs.url=${url}`, "lfs", "push", "origin", "main");
    await git(theirs, "push", "-q", "origin", ...["main", ...also].map(branch => `HEAD:refs/heads/${branch}`));
    return git(theirs, "rev-parse", "HEAD");
  };
  await git(folder, "init", "-q", "--bare", "-b", "main", "remote.git");
  await git(folder, "init", "-q", "-b", "main", theirs);
  await git(theirs, "remote", "add", "origin", path.join(folder, "remote.git"));
  await git(theirs, "config", "lfs.locksverify", "false");
  await publish({ ...rules, ".lfsconfig": `[lfs]\n\turl = ${url}\n`, "readme.md": "one\n" });
  await git(folder, "clone", "-q", "remote.git", ours);
  return { folder, home, theirs, ours, env, lfs, git, publish, also, remove: () => rm(folder, { recursive: true, force: true, maxRetries: 3 }) };
}
