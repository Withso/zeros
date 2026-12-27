export const configurations = ["beforeA", "A", "C", "A-independent", "C-independent"];
export const rounds = { default: 5, independent: 3 };
const frame = 1000 / 60;
export const floors = {
  startMs: frame, openMs: frame, firstShortMs: frame, returnShortMs: frame, returnLongMs: frame,
  legacyOpenMs: frame, legacySwitchMs: frame, idleMiB: 10,
};
export const switches = [2, 3, 4, 5, 6, 7, 8, 9, 0, 1];

export function schedule() {
  // No consecutive launches of the same revision, including across round boundaries.
  return [[0, 1, 2], [0, 1, 2, 3, 4], [1, 2, 0, 4, 3], [2, 3, 0, 1, 4], [0, 2, 1], [2, 1, 0]]
    .flatMap((order, round) => order.map(index => ({
      round, id: configurations[index], idleMs: round === 0 ? 0 : round === rounds.default ? 300_000 : 60_000,
    })));
}

const median = values => {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
};
const mad = values => {
  const middle = median(values);
  return median(values.map(value => Math.abs(value - middle)));
};
function distribution(values) {
  if (!values.length || !values.every(x => Number.isFinite(x) && x >= 0)) throw new Error("Incomplete measurements");
  return { median: median(values), mad: mad(values), min: Math.min(...values), max: Math.max(...values) };
}

// The landing chat (0) and the long chat (1) have already been opened.
export function switchTimes(clicks) {
  if (clicks.length !== switches.length || switches.some((index, i) => clicks[i]?.index !== index))
    throw new Error("Unexpected chat sequence");
  const presses = clicks.map(click => click.pressMs);
  if (presses.some(ms => !Number.isFinite(ms) || ms < 0)) throw new Error("Missing press timing");
  return {
    firstShortMs: median(presses.slice(0, 8)),
    returnShortMs: presses[8],
    returnLongMs: presses[9],
    legacySwitchMs: distribution(clicks.map(click => click.automationMs)).median,
  };
}

export function compare(earlier, later, floor) {
  if (earlier.length !== later.length) throw new Error("Unpaired comparison");
  const baseline = distribution(earlier).median;
  distribution(later);
  const deltas = later.map((x, i) => x - earlier[i]);
  const difference = median(deltas);
  const threshold = Math.max(floor, baseline * 0.02, 3 * mad(deltas), (Math.max(...deltas) - Math.min(...deltas)) / 2);
  const clear = Math.abs(difference) > threshold && deltas.every(x => Math.sign(x) === Math.sign(difference));
  return { difference, percent: baseline ? 100 * difference / baseline : null, threshold,
    result: !clear ? "no difference measured" : difference > 0 ? "higher" : "lower" };
}

export function summarize(rows) {
  for (const id of configurations) {
    if (rows.filter(row => row.id === id && row.round > 0).length !== (id.endsWith("-independent") ? rounds.independent : rounds.default))
      throw new Error("Incomplete measurements");
  }
  const series = (id, key) => rows.filter(row => row.id === id && row.round > 0)
    .sort((a, b) => a.round - b.round).map((row, i) => {
      if (row.round !== i + 1) throw new Error("Unpaired round");
      return row[key];
    });
  const metrics = read => Object.fromEntries(Object.keys(floors).map(key => [key, read(key)]));
  const stats = id => metrics(key => distribution(series(id, key)));
  const delta = (a, b) => metrics(key => compare(series(a, key), series(b, key), floors[key]));
  return {
    default: { beforeA: stats("beforeA"), A: stats("A"), C: stats("C") },
    independent: { A: stats("A-independent"), C: stats("C-independent") },
    comparisons: {
      default: { AvsBeforeA: delta("beforeA", "A"), CvsBeforeA: delta("beforeA", "C"), CvsA: delta("A", "C") },
      independent: { CvsA: delta("A-independent", "C-independent") },
    },
  };
}
