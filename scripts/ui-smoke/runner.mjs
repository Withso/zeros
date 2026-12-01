import { appendFileSync } from "node:fs";

import {
  scenarioRegistry,
  selectScenarioSteps,
  SHARD_COUNT,
} from "./scenarios.mjs";

// Poll-based waits preserve the serial runner's event-timing contracts.
export async function waitFor(fn, _label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

async function seedOrigin(page, harnessBase) {
  // A blank same-origin fixture lets existing scenarios read page.url() and
  // storage before their own navigation without booting an unrelated app.
  const url = `${harnessBase}/ui-smoke-origin.html`;
  await page.route(
    url,
    (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>UI smoke origin</title>",
      }),
    { times: 1 },
  );
  await page.goto(url);
}

export async function runSmokeScenarios({
  shard,
  scenarios,
  newPage,
  harnessBase,
  pageUrl,
  check,
  pageErrors,
  loadModule = (specifier) => import(new URL(specifier, import.meta.url)),
  // CI passes 1: a failed scenario reruns once in a fresh page. A pass on
  // retry is reported (::warning:: + job summary) so flakes stay countable;
  // a second failure fails as before. Local runs keep 0 and show every flake.
  retries = 0,
}) {
  const byId = new Map(
    scenarioRegistry.map((scenario) => [scenario.id, scenario]),
  );
  const steps = selectScenarioSteps(shard, scenarios);
  // A shard or a named scenario runs without the units before it, so each
  // unit gets the page its fixture describes instead of the full run's.
  const isolated = shard !== undefined || scenarios !== undefined;
  const label = shard ? `shard ${shard}/${SHARD_COUNT}` : "scenario";
  const pages = new Map();
  const livePages = new Set();
  let pageNumber = 0;
  const pageKey = (scenario) => (isolated ? scenario.id : scenario.fixture.page);
  const remaining = new Map();
  for (const { id } of steps) {
    const key = pageKey(byId.get(id));
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }

  const createPage = async (scenario, owner, reportAttemptError) => {
    const { fixture } = scenario;
    const page = await newPage({ viewport: fixture.viewport });
    livePages.add(page);
    const number = ++pageNumber;
    const state = { page, consoleLines: [], owner };
    page.on("pageerror", (err) => {
      pageErrors.push(`${state.owner} [page ${number}]: ${err.message}`);
      reportAttemptError?.(err.message);
    });
    if (fixture.page === "main") {
      page.on("console", (msg) => state.consoleLines.push(msg.text()));
    }
    if (fixture.navigation === "origin") {
      if (isolated) await seedOrigin(page, harnessBase);
      else await page.goto(pageUrl, { waitUntil: "networkidle" });
    }
    return state;
  };
  const closePage = async (page) => {
    await page.close();
    livePages.delete(page);
  };
  // Only a failed check from the final attempt counts against the run.
  const attempt = async (id, run, limit = retries) => {
    let firstFailure;
    for (let tries = 0; ; tries++) {
      let failedCheck;
      let pageError;
      const attemptCheck = (...args) => {
        if (!args[1]) failedCheck ??= args;
        if (args[1] || tries >= limit) check(...args);
      };
      let crash;
      try {
        await run(attemptCheck, (message) => { pageError ??= message; });
      } catch (error) {
        crash = error;
      }
      const passed = !crash && !failedCheck && pageError === undefined;
      if (passed && tries > 0) reportRetried(id, firstFailure);
      if (tries >= limit) { if (crash) throw crash; return; }
      if (passed) return;
      const first = crash ? String(crash?.message ?? crash).split("\n")[0]
        : failedCheck ? `${failedCheck[0]}: ${failedCheck[2]}` : `page error: ${pageError}`;
      console.log(`ui-smoke-composer: retrying ${id} in a fresh page after: ${first}`);
      firstFailure ??= first;
    }
  };
  const reportRetried = (id, first) => {
    console.log(`::warning::UI smoke scenario ${id} passed on retry; first failure: ${first}`);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY,
        `- UI smoke scenario \`${id}\` passed only on retry; first failure: ${first.slice(0, 300)}\n`);
  };

  try {
    for (const { id, phase } of steps) {
      const scenario = byId.get(id);
      const owner = phase ? `${id} (${phase})` : id;
      const module = await loadModule(scenario.module);
      const key = pageKey(scenario);
      const started = Date.now();
      if (isolated)
        console.log(
          `ui-smoke-composer: ${label} — ${owner}`,
        );
      if (scenario.regressions) {
        for (const regression of [undefined, ...module[scenario.regressions]]) {
          const caseOwner = regression ? `${id} (${regression})` : owner;
          await attempt(caseOwner, async (report, reportAttemptError) => {
            const { page } = await createPage(
              scenario, caseOwner, reportAttemptError,
            );
            try {
              await module[scenario.run]({
                page,
                check: report,
                harnessBase,
                ...(regression === undefined ? {} : { regression }),
              });
            } finally {
              await closePage(page);
            }
          });
        }
      } else {
        const phaseConfig = scenario.phases?.[phase];
        // Phases share one page's history, and a full run shares pages across
        // scenarios: retry only independent shard scenarios.
        const independent = isolated && !scenario.phases;
        await attempt(owner, async (report, reportAttemptError) => {
          let state = pages.get(key);
          if (!state) {
            state = await createPage(
              scenario, owner, independent ? reportAttemptError : undefined,
            );
            if (!independent) pages.set(key, state);
          }
          // A retained page remembers the last scenario or phase run on it.
          state.owner = owner;
          try {
            if (isolated && phaseConfig)
              await state.page.setViewportSize(phaseConfig.viewport);
            await module[phaseConfig?.run ?? scenario.run]({
              ...state,
              check: report,
              waitFor,
              harnessBase,
              pageUrl,
            });
          } finally {
            // Include errors delivered while closing the page in this attempt.
            if (independent) await closePage(state.page);
          }
        }, independent ? retries : 0);
        remaining.set(key, remaining.get(key) - 1);
        const state = pages.get(key);
        if (
          state &&
          remaining.get(key) === 0 &&
          (isolated || scenario.fixture.page !== "main")
        ) {
          await closePage(state.page);
          pages.delete(key);
        }
      }
      if (isolated)
        console.log(
          `ui-smoke-composer: completed ${owner} in ${((Date.now() - started) / 1000).toFixed(2)}s`,
        );
    }
  } finally {
    try {
      for (const page of livePages) await closePage(page);
    } finally {
      checkPageErrors({ pageErrors, check, shard });
    }
  }
}

export function checkPageErrors({ pageErrors, check, shard }) {
  // Enforce the whole-run invariant in every shard. Emit its successful check
  // once across the partition so full/sharded check-name multisets still match.
  if (pageErrors.length > 0 || shard === undefined || shard === SHARD_COUNT) {
    check(
      "no uncaught page errors",
      pageErrors.length === 0,
      pageErrors.join("; "),
    );
  }
}
