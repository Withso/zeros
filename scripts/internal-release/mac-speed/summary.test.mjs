import assert from "node:assert/strict";
import test from "node:test";
import { compare, configurations, schedule, summarize, switchTimes } from "./summary.mjs";

test("excludes one warm-up per build, rotates five default and three independent rounds, and keeps one five-minute reading", () => {
  const rows = schedule();
  assert.deepEqual(rows.filter(row => !row.round).map(row => row.id), configurations.slice(0, 3));
  assert.equal(rows.length, 24);
  for (let round = 1; round <= 5; round++) {
    const group = rows.filter(row => row.round === round);
    assert.deepEqual(new Set(group.map(row => row.id)), new Set(round <= 3 ? configurations : configurations.slice(0, 3)));
  }
  assert.deepEqual(new Set(rows.filter(row => row.idleMs === 300_000).map(row => row.id)), new Set(configurations.slice(0, 3)));
  assert.equal(rows.reduce((ms, row) => ms + row.idleMs, 0), 33 * 60_000);
  assert.ok(rows.every((row, index) => row.id.split("-")[0] !== rows[index-1]?.id.split("-")[0]));
  const samples = rows.map(({ id, round }) => {
    const value = round === 0 ? 99999 : round + (id === "C" ? 150 : 100);
    return { id, round, startMs: value, openMs: value, firstShortMs: value, returnShortMs: value, returnLongMs: value,
      legacyOpenMs: value, legacySwitchMs: value, idleMiB: value };
  });
  const result = summarize(samples.reverse());
  assert.equal(result.default.A.startMs.median, 103);
  assert.equal(result.default.C.startMs.max, 155);
  assert.equal(result.independent.A.startMs.max, 103);
  assert.equal(result.comparisons.default.CvsA.openMs.difference, 50);
  assert.equal(result.comparisons.independent.CvsA.openMs.difference, 0);
  assert.throws(() => summarize(samples.slice(1)));
});

test("requires a consistent direction and a change larger than variation and the measurement floor", () => {
  const base = Array(6).fill(100);
  assert.equal(compare(base, [150, 149, 150, 151, 150, 152], 16.67).result, "higher");
  assert.equal(compare(base, [140, 150, 151, 90, 148, 150], 16.67).result, "no difference measured");
  assert.equal(compare(base, [101, 102, 103, 170, 171, 172], 16.67).result, "no difference measured");
  assert.equal(compare(base, Array(6).fill(95), 16.67).result, "no difference measured");
  assert.equal(compare(base, Array(6).fill(65), 16.67).result, "lower");
  assert.throws(() => compare(base, [], 10));
});

import { tree } from "./machine.mjs";
test("counts detached engine descendants, attached engines once, and no unrelated processes", () => {
  const rows = [{ pid: 5, parent: 4 }, { pid: 1, parent: 0 }, { pid: 2, parent: 1 }, { pid: 3, parent: 0 }, { pid: 4, parent: 0 }];
  assert.deepEqual(tree(rows, [1, 4]).map(p => p.pid), [5, 1, 2, 4]);
  assert.deepEqual(tree(rows, [1, 2]).map(p => p.pid), [1, 2]);
});

test("separates first visits from both returns and keeps the old ten-click clock separate", () => {
  const clicks = [2, 3, 4, 5, 6, 7, 8, 9, 0, 1].map((index, i) => ({
    index, pressMs: 10 * index + 1, automationMs: 300 + i,
  }));
  assert.deepEqual(switchTimes(clicks), {
    firstShortMs: 56, returnShortMs: 1, returnLongMs: 11, legacySwitchMs: 304.5,
  });
  assert.throws(() => switchTimes(clicks.slice(1)));
  assert.throws(() => switchTimes(clicks.toReversed()));
  assert.throws(() => switchTimes(clicks.with(9, { ...clicks[9], pressMs: undefined })));
});
