export const configurations = ["beforeA", "A", "C", "A-independent", "C-independent"];
export const rounds = 6;
export const floors = { startMs: 1000 / 60, openMs: 1000 / 60, switchMs: 1000 / 60, idleMiB: 10 };

// Five rotations put each configuration in each position. Reverse the order for the last round.
export function schedule() {
  return Array.from({ length: rounds + 1 }, (_, round) => {
    const offset = round - 1;
    const order = round === 0 ? configurations : round === rounds ? [...configurations].reverse()
      : [...configurations.slice(offset), ...configurations.slice(0, offset)];
    return order.map(id => ({ round, id }));
  }).flat();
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
  if (values.length !== rounds || !values.every(x => Number.isFinite(x) && x >= 0)) throw new Error("Incomplete measurements");
  return { median: median(values), mad: mad(values), min: Math.min(...values), max: Math.max(...values) };
}

export function compare(earlier, later, floor) {
  const baseline = distribution(earlier).median;
  distribution(later);
  const deltas = later.map((x, i) => x - earlier[i]);
  const difference = median(deltas);
  const threshold = Math.max(floor, baseline * 0.02, 3 * mad(deltas));
  const clear = Math.abs(difference) > threshold && deltas.every(x => Math.sign(x) === Math.sign(difference));
  return { difference, percent: baseline ? 100 * difference / baseline : null, threshold,
    result: !clear ? "no difference measured" : difference > 0 ? "higher" : "lower" };
}

export function summarize(rows) {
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
