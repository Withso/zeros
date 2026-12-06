/** Milestones of the first engine start after the app launches, in order. */
export type LaunchMilestone =
  | "spawn-requested"
  | "prerequisites"
  | "child-started"
  | "engine-ready"
  | "verified";

/** Records each milestone once, as ms since the main process started, and
 * reports the line once, when the engine is verified. Closed labels only: no
 * paths, ports or identifiers. Later respawns are not launches. */
export function createLaunchTimeline(
  now: () => number = () => performance.now(),
  log: (line: string) => void = (line) => console.log(line),
): { mark(milestone: LaunchMilestone): void } {
  const marks = new Map<LaunchMilestone, number>();
  let reported = false;
  return {
    mark(milestone) {
      if (reported || marks.has(milestone)) return;
      marks.set(milestone, Math.round(now()));
      if (milestone !== "verified") return;
      reported = true;
      log(`[Zeros] launch timeline (ms since start): ${[...marks].map(([name, ms]) => `${name}=${ms}`).join(" ")}`);
    },
  };
}
