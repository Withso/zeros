import { mkdtemp, open, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import { ApplicationEnvironment } from "../../credentials/application-environment";
import { config } from "../../__tests__/worker-fixtures";
import { WorkspaceSetup } from "../setup";
import { SetupLog } from "../setup-log";

const LIMIT = 256 * 1024;
const LEFT_OUT = /^\[\d+(?:\.\d)? [KM]B left out here\]$/;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function run(print: (output: (chunk: Buffer) => void, setup: () => WorkspaceSetup) => Promise<void>, secret?: string) {
  const directory = await mkdtemp(join(tmpdir(), "worker-setup-log-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const application = new ApplicationEnvironment();
  application.protect([secret]);
  const setup: WorkspaceSetup = new WorkspaceSetup({ directory, workspace: { ...config.workspace, checkoutPath: directory, setup: "true" },
    gitEnvironment: {}, application, activity: () => {}, runner: async (_file, _args, options) => { await print(options.output, () => setup); return 1; } });
  cleanups.push(() => setup.dispose());
  setup.start(true);
  await setup.done();
  const info = await setup.info();
  return { setup, info, lines: info.log.split("\r\n"), file: await readFile(join(directory, "workspace-setup", `${config.workspace.id}.log`)) };
}
const line = (index: number) => `line ${index} ${"x".repeat(1 + index % 90)}\n`;

it("keeps how a long setup began and how it ended, with one line for what was left out", async () => {
  const count = 40_000;
  const { setup, info, lines, file } = await run(async output => {
    for (let index = 0; index < count; index++) output(Buffer.from(line(index)));
    output(Buffer.from("ERR_PNPM_FETCH_401\n"));
  });
  expect(file.length).toBeLessThan(LIMIT);
  expect(file.length).toBeGreaterThan(LIMIT / 2);
  expect(lines.slice(0, 3)).toEqual([line(0), line(1), line(2)].map(text => text.trimEnd()));
  expect(lines.slice(-3)).toEqual([line(count - 1).trimEnd(), "ERR_PNPM_FETCH_401", ""]);
  // Every other line is whole and in its order, and the gap has the size that the line says.
  const gap = lines.findIndex(text => LEFT_OUT.test(text));
  expect(lines.filter(text => LEFT_OUT.test(text))).toHaveLength(1);
  const before = gap, after = Number(/^line (\d+) /.exec(lines[gap + 1]!)![1]);
  expect(lines.slice(0, gap)).toEqual(Array.from({ length: before }, (_, index) => line(index).trimEnd()));
  expect(lines.slice(gap + 1, -2)).toEqual(Array.from({ length: count - after }, (_, index) => line(after + index).trimEnd()));
  const missing = Array.from({ length: after - before }, (_, index) => line(before + index).length).reduce((sum, length) => sum + length, 0);
  expect(lines[gap]).toBe(`[${(missing / 1_000_000).toFixed(1)} MB left out here]`);
  // Nothing is missing at its end, which is what an older phone reads from `truncated`.
  expect(info.truncated).toBe(false);
  expect((await setup.output(2))!.lines).toEqual([line(count - 1).trimEnd(), "ERR_PNPM_FETCH_401"]);
});

it("shows the newest lines while a long setup still runs, and only adds to them between two cuts", async () => {
  const seen: { state: string | null; log: string; newest: string }[] = [];
  await run(async (output, setup) => {
    for (let index = 0; index < 12_000; index++) {
      output(Buffer.from(line(index)));
      if (index % 100) continue;
      const { state, log } = await setup().info();
      seen.push({ state, log, newest: line(index).replace("\n", "\r\n") });
    }
  });
  expect(seen).toHaveLength(120);
  expect(seen.every(({ state, log, newest }) => state === "running" && log.endsWith(newest))).toBe(true);
  const redrawn = seen.filter(({ log }, index) => index && !log.startsWith(seen[index - 1]!.log)).length;
  expect(redrawn).toBeGreaterThan(0);
  expect(redrawn).toBeLessThan(12);
});

it("never cuts a character, also without a single line end", async () => {
  const { info, file } = await run(async output => {
    const text = Buffer.from("🙂é".repeat(120_000));
    for (let at = 0; at < text.length; at += 65_521) output(text.subarray(at, at + 65_521));
  }, "a secret of some length");
  expect(file.length).toBeLessThan(LIMIT);
  expect(info.log).not.toContain("\uFFFD");
  expect(info.log.split("\r\n").filter(text => LEFT_OUT.test(text))).toHaveLength(1);
});

it("cuts a progress line that is written over and over between two of its states", async () => {
  const { lines } = await run(async output => {
    for (let index = 0; index < 20_000; index++) output(Buffer.from(`\rProgress: resolved ${index}, done`));
    output(Buffer.from("\nDone in 3s\n"));
  });
  const gap = lines.findIndex(text => LEFT_OUT.test(text));
  expect(lines[gap + 1]).toMatch(/^\r?Progress: resolved \d+, done\r/);
  expect(lines.at(-2)).toBe("Done in 3s");
});

it("hides a secret wherever the cut falls", async () => {
  const secret = "s3cret-value-of-the-workspace";
  const { info } = await run(async output => {
    for (let index = 0; index < 30_000; index++) output(Buffer.from(`${secret}${index % 7 ? " " : "\n"}`));
  }, secret);
  expect(info.log).toContain("[redacted]");
  expect(info.log).not.toMatch(/s3cret|workspace/);
});

it("says KB below a megabyte", async () => {
  const { lines } = await run(async output => { for (let index = 0; index < 6_000; index++) output(Buffer.from(line(index))); });
  expect(lines.filter(text => LEFT_OUT.test(text))).toEqual([expect.stringMatching(/^\[\d{2,3} KB left out here\]$/)]);
});

it("makes up for a write that failed, without a hole in the file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "worker-setup-log-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const file = await open(join(directory, "log"), "w");
  cleanups.push(() => file.close());
  let full = true, errors = 0;
  const disk = { write: (...args: unknown[]) => full ? Promise.reject(new Error("ENOSPC")) : (file.write as (...args: unknown[]) => unknown)(...args),
    truncate: (size: number) => file.truncate(size) } as unknown as typeof file;
  const log = new SetupLog(disk, () => { errors++; });
  log.write("one\n"); await log.written();
  full = false;
  log.write("two\n"); await log.written();
  expect(errors).toBe(1);
  expect(await readFile(join(directory, "log"), "utf8")).toBe("one\ntwo\n");
});
