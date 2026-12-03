import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

const cleanup: string[] = [];
afterEach(async () => { for (const directory of cleanup.splice(0)) await rm(directory, { recursive: true, force: true }); });
const client = fileURLToPath(new URL("../client.ts", import.meta.url));
const tsx = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../../../node_modules/.bin/tsx");
type Run = { stdout: Buffer; stderr: string; code: number };
const run = (file: string, args: string[]) => new Promise<Run>(done => {
  execFile(file, args, { encoding: "buffer", maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) =>
    done({ stdout, stderr: stderr.toString("utf8"), code: error ? Number((error as { code?: unknown }).code ?? 1) : 0 }));
});

it("relays a captured gh's stdout byte for byte, its stderr, and its exit code", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gh-forwarding-"));
  cleanup.push(directory);
  // Binary bytes, a large write, interleaved stderr, a PR URL and a failing exit.
  const fake = join(directory, "gh");
  await writeFile(fake, `#!/bin/sh
printf 'Creating pull request\\n'
printf '\\000\\001\\377\\376 bytes\\n'
printf 'warning: one\\n' >&2
head -c 300000 /dev/zero | tr '\\000' 'x'
printf '\\nhttps://github.com/o/r/pull/7\\n'
exit 3
`);
  await chmod(fake, 0o755);
  const runner = join(directory, "runner.mts");
  await writeFile(runner, `import { spawnGh } from ${JSON.stringify(client)};
const result = await spawnGh(${JSON.stringify(fake)}, [], process.env, true);
process.stderr.write("\\n" + JSON.stringify(result === 1 ? { code: 1 } : { code: result.code, url: result.stdout?.match(/https:[^\\n]+/)?.[0] }) + "\\n");
process.exitCode = result === 1 ? 1 : result.code;
`);
  const [direct, relayed] = await Promise.all([run(fake, []), run(tsx, [runner])]);
  expect(relayed.stdout.equals(direct.stdout)).toBe(true);
  expect(relayed.code).toBe(direct.code);
  expect(relayed.stderr.startsWith(direct.stderr)).toBe(true);
  expect(JSON.parse(relayed.stderr.slice(direct.stderr.length).trim())).toEqual({ code: 3, url: "https://github.com/o/r/pull/7" });
}, 30_000);
