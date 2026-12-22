import { schedule, summarize } from "./summary.mjs";

export const hardStopMs = 45 * 60_000;
export const cleanupReserveMs = 120_000;

export function argumentsFor(args, platform, uid) {
  const [flag, action, target] = args;
  if (platform !== "darwin" || !Number.isInteger(uid) || uid <= 0 || flag !== "--disposable-mac" || args.length !== 3)
    throw new Error("Expected a disposable Mac");
  if (action === "build" ? !/^[0-9a-f]{40}$/.test(target) :
    !["measure", "clean"].includes(action) || !/^\/private\/tmp\/zspeed-[A-Za-z0-9]{6}$/.test(target))
    throw new Error("Expected a commit or session");
  return { action, target };
}

/** A launch and its clicks take under a minute. One that hangs must not use up the whole window. */
export const trialMs = 6 * 60_000;
function within(ms) {
  let timer;
  const passed = new Promise((_, fail) => { timer = setTimeout(() => fail(new Error("Trial took too long")), ms); });
  passed.catch(() => {});
  return { passed, clear: () => clearTimeout(timer) };
}

export async function runTrials(report, controller, create, ms = hardStopMs - cleanupReserveMs) {
  const { signal } = controller;
  const abort = () => controller.abort("deadline");
  const timer = setTimeout(abort, ms);
  const deadline = performance.now() + ms;
  report.missing = schedule();
  report.ok = false;
  try {
    while (report.missing.length) {
      if (performance.now() >= deadline) abort();
      signal.throwIfAborted();
      const turn = report.current = report.missing[0];
      const trial = create(turn, signal);
      let reject;
      const interrupted = new Promise((_, fail) => { reject = () => fail(new Error("Interrupted")); });
      signal.addEventListener("abort", reject, { once: true });
      const limit = within(turn.idleMs + trialMs);
      try {
        const result = await Promise.race([trial.measure(), interrupted, limit.passed]);
        signal.throwIfAborted();
        (turn.round ? report.samples : report.warmups).push({ ...turn, ...result });
        report.missing.shift();
      } finally {
        signal.removeEventListener("abort", reject);
        limit.clear();
        await trial.close();
      }
    }
    report.summary = summarize(report.samples);
    delete report.current;
    report.stage = "complete";
    report.ok = true;
  } catch {
    if (signal.aborted) report.stage = signal.reason === "deadline" ? "deadline" : "interrupted";
  } finally { clearTimeout(timer); }
}
