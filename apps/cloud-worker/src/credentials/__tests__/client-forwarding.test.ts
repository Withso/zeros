import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

const cleanup: string[] = [];
afterEach(async () => { for (const directory of cleanup.splice(0)) await rm(directory, { recursive: true, force: true }); });
const client = fileURLToPath(new URL("../client.ts", import.meta.url));
const github = fileURLToPath(new URL("../github.ts", import.meta.url));
const tsx = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../../../node_modules/.bin/tsx");
type Run = { stdout: Buffer; stderr: string; code: number };
/** `command` as an agent's shell runs it, its stdout into `reader`. */
const run = (directory: string, command: string[], reader: string) => new Promise<Run>(done => {
  execFile("bash", ["-c", `set -o pipefail; "$@" ${reader}`, "_", ...command], { cwd: directory, encoding: "buffer", maxBuffer: 8 * 1024 * 1024 },
    (error, stdout, stderr) => done({ stdout, stderr: stderr.toString("utf8"), code: error ? Number((error as { code?: unknown }).code ?? 1) : 0 }));
});

/** gh as the agent's wrapper runs it, with a broker answering its token and recording what it was told. */
async function wrapper(script: string) {
  const directory = await mkdtemp(join(tmpdir(), "gh-forwarding-"));
  cleanup.push(directory);
  const fake = join(directory, "gh"), runner = join(directory, "runner.mts"), reports = join(directory, "reports.json");
  await writeFile(fake, `#!/bin/sh\n${script}`);
  await chmod(fake, 0o755);
  await writeFile(runner, `import { mkdir, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { GithubBroker } from ${JSON.stringify(github)};
import { ghExecution, runGh } from ${JSON.stringify(client)};
const directory = \`/tmp/zeros-github-\${randomUUID()}\`, reports: unknown[] = [];
await mkdir(directory, { mode: 0o700 });
const broker = new GithubBroker(\`\${directory}/github.sock\`, async () => ({ token: "fixture-gh", expiresAt: Date.now() + 120_000 }),
  created => { reports.push(created ?? null); });
await broker.start();
const code = await runGh(process.argv.slice(2), { ...process.env, GH_ZEROS_BROKER_SOCKET: broker.socketPath }, ghExecution(${JSON.stringify(fake)}));
await broker.dispose(); await rm(directory, { recursive: true, force: true });
await writeFile(${JSON.stringify(reports)}, JSON.stringify(reports));
process.exitCode = code;
`);
  const both = async (args: string[], reader = "") => {
    const [direct, relayed] = await Promise.all([run(directory, [fake, ...args], reader), run(directory, [tsx, runner, ...args], reader)]);
    return { direct, relayed, reports: JSON.parse(await readFile(reports, "utf8")) as unknown[] };
  };
  return { directory, both };
}

it("leaves gh's stdout, stderr and exit code as the agent's shell gave them", async () => {
  // Binary bytes, a large write, interleaved stderr and a failing exit.
  const f = await wrapper(`printf 'Creating pull request\\n'
printf '\\000\\001\\377\\376 bytes\\n'
printf 'warning: one\\n' >&2
head -c 300000 /dev/zero | tr '\\000' 'x'
printf '\\nhttps://github.com/o/r/pull/7\\n'
exit 3
`);
  const { direct, relayed, reports } = await f.both(["pr", "create"]);
  expect(relayed.stdout.equals(direct.stdout)).toBe(true);
  expect(relayed.stderr).toBe(direct.stderr);
  expect([direct.code, relayed.code]).toEqual([3, 3]);
  expect(reports).toEqual([]);
}, 30_000);

it("fails as gh does when the reader has gone", async () => {
  // gh's help to a closed pipe: its own write fails.
  const f = await wrapper(`trap '' PIPE
sleep 0.5
printf 'Create a pull request on GitHub.\\n' || exit 1
exit 0
`);
  const { direct, relayed, reports } = await f.both(["pr", "create", "--help"], "| true");
  expect([direct.code, relayed.code]).toEqual([1, 1]);
  expect(reports).toEqual([]);
}, 30_000);

it("keeps gh's stderr footer after its stdout on one slow reader, and reports the PR it created in the working directory", async () => {
  // Just over a pipe's buffer: a relay of gh's stdout let the footer overtake its tail in most runs.
  const f = await wrapper(`head -c 70000 /dev/zero | tr '\\000' 'x'
printf '\\nhttps://github.com/o/r/pull/7\\n'
printf 'A new release of gh is available.\\n' >&2
exit 0
`);
  for (let attempt = 0; attempt < 10; attempt++) {
    const { direct, relayed, reports } = await f.both(["pr", "create"], "2>&1 | (sleep 0.3; cat)");
    expect(direct.stdout.subarray(-40).toString()).toContain("A new release");
    expect([attempt, relayed.stdout.equals(direct.stdout)]).toEqual([attempt, true]);
    expect([direct.code, relayed.code]).toEqual([0, 0]);
    expect(reports).toEqual([{ cwd: await realpath(f.directory) }]);
  }
}, 60_000);
