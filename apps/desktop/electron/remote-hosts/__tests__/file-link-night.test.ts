// The rehearsal of the night of file links in minutes (file-link-world.ts).
import { expect, it } from "vitest";
import { fileLinkNight } from "./file-link-night";
import { DATABASE, fileLinkWorld, hour, minute } from "./file-link-world";

const plan = { usdPerHour: 0.036, usd: 5, hour, minute, hours: 24, asleepHours: 5, stop: new AbortController().signal };

it.runIf(process.platform === "linux" && !!DATABASE && process.env.ZEROS_TEST_FILE_LINK_NIGHT === "1")("goes through the whole night, and leaves nothing", async () => {
  const t = await fileLinkWorld(), said: string[] = [];
  const report = await fileLinkNight(t.zeros, { ...plan, ids: t.ids, say: line => { said.push(line); console.error(line); } });
  console.error(JSON.stringify(report, null, 1));
  expect(report).toMatchObject({ ok: true, endedBecause: "done", failures: [], missing: 0, unexpected: 0, writtenAgain: 0, conflicts: { made: 2, named: 2 }, sleptAlone: true, wokenByLink: 0, removed: { links: true, workspaces: true } });
  expect(await t.left()).toEqual({ links: 0, states: ["deleted", "deleted"] });
  expect(said.length).toBeGreaterThan(5);
}, 6 * 60_000);

it.runIf(process.platform === "linux" && !!DATABASE && process.env.ZEROS_TEST_FILE_LINK_NIGHT === "1").each(["money", "interrupted"])("ends by %s, and leaves nothing", async why => {
  const t = await fileLinkWorld(), stop = new AbortController();
  if (why === "interrupted") setTimeout(() => stop.abort(), 9_000);
  const report = await fileLinkNight(t.zeros, { ...plan, ids: t.ids, usd: why === "money" ? 0.08 : 5, stop: stop.signal, say: line => console.error(line) });
  console.error(JSON.stringify(report));
  expect(report).toMatchObject({ ok: false, endedBecause: why, removed: { links: true, workspaces: true } });
  expect(await t.left()).toEqual({ links: 0, states: ["deleted", "deleted"] });
}, 3 * 60_000);

it.runIf(process.platform === "linux" && !!DATABASE && process.env.ZEROS_TEST_FILE_LINK_NIGHT === "1")("says what was lost, written again and woken", async () => {
  const t = await fileLinkWorld({ faulty: true });
  const report = await fileLinkNight(t.zeros, { ...plan, asleepHours: 3, ids: t.ids, say: line => console.error(line) });
  console.error(JSON.stringify(report));
  expect(report).toMatchObject({ ok: false, endedBecause: "done", writtenAgain: 1, wokenByLink: 1, removed: { links: true, workspaces: true } });
  for (const said of [/deep\/er\/new-a-1\.txt isn't right in the second workspace/, /the sleeping workspace was/, /new-b-0\.txt was written again in the second workspace/])
    expect(report.failures.filter(line => said.test(line))).toHaveLength(1);
  expect(await t.left()).toEqual({ links: 0, states: ["deleted", "deleted"] });
}, 4 * 60_000);
