import { Pen } from "@wonder-design/icons-react";
import { expect } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { designEmptyStateIcon } from "./ui-smoke-design-helpers.mjs";

const types = ["files", "changes", "review", "design", "browser", "terminal", "simulator"];
// Browser tabs have no banner: their status is a bottom card over content,
// or the page's empty state when there is none.
const bannerTypes = types.filter((type) => type !== "browser");
const copy = {
  files: ["Files", "files", "Retry to load files."],
  changes: ["Changes", "changes", "Choose another comparison or retry."],
  review: ["The review", "the review", "Retry to load the review."],
  design: ["Design", "Design", "Retry to load Design."],
  browser: ["The preview", "the preview", "Retry to load the preview."],
  terminal: [
    "The terminal",
    "the terminal",
    "Retry to reconnect the terminal.",
  ],
  simulator: ["The simulator", "the simulator", "Retry to load the simulator."],
};
const pendingCopy = {
  files: "Files appear when the workspace is ready.",
  changes: "Changes appear when the workspace is ready.",
  review: "The review appears when the workspace is ready.",
  design: "Design appears when the workspace is ready.",
  browser: "The preview appears when the workspace is ready.",
  terminal: "The terminal opens when the workspace is ready.",
  simulator: "The simulator opens when the workspace is ready.",
};
// Cloud: one empty state for every not-ready case (owner ruling 2026-11-13).
const cloudNotReadyCopy = {
  ...pendingCopy,
  review: "Review comments appear when the workspace is ready.",
  terminal: "Terminal appears when the workspace is ready.",
};
const unavailableCopy = {
  files: "Files aren't available.",
  changes: "Changes aren't available.",
  review: "The review isn't available.",
  design: "Design isn't available.",
  browser: "The preview isn't available.",
  terminal: "The terminal isn't available.",
  simulator: "The simulator isn't available.",
};

export async function runWorkbenchStatusSmoke({ page, check, harnessBase }) {
  const screenshotDirectory = process.env.ZEROS_UI_SMOKE_SCREENSHOT_DIR;
  if (screenshotDirectory)
    await mkdir(screenshotDirectory, { recursive: true });
  const screenshot = async (type, state, theme = "dark") => {
    if (screenshotDirectory)
      await page.screenshot({
        path: join(screenshotDirectory, `${type}-${state}-${theme}.png`),
        animations: "disabled",
      });
  };
  const banner = () => page.locator("[data-workbench-banner]:visible");
  const empty = () => page.locator("[data-workbench-empty]:visible");
  const statusCard = () =>
    page.locator('[data-browser-notice="frame-status"]:visible');
  const noToast = () =>
    expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
  await page.clock.install();
  // Freeze fake time across each 10 s connection threshold: with the clock
  // running, CI latency between steps crossed its 100 ms assertion margin.
  // pauseAt refuses past targets, so jump 1 s past the page's current time.
  const pauseClock = async () =>
    page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
  for (const theme of ["dark", "light"]) for (const workspace of ["local", "organization-local"]) {
    await page.goto(`${harnessBase}/harness-workbench-status.html?cold`);
    await page.waitForFunction(() => !!window.workbenchStatusFixture);
    await pauseClock();
    await page.evaluate(({ theme, workspace }) => {
      window.workbenchStatusFixture.theme(theme);
      window.workbenchStatusFixture.render("files", { workspace });
    }, { theme, workspace });
    await page.clock.fastForward(15_000);
    await expect(banner()).toHaveCount(0);
    await expect(empty()).toHaveCount(0);
    await noToast();
    // Neither placement paints a pending connection banner. Switching back
    // still restores the Local owner's confirmed content independently.
    await page.evaluate(() => window.workbenchStatusFixture.render("files", { workspace: "a" }));
    await expect(banner()).toHaveCount(0);
    await page.evaluate(workspace => window.workbenchStatusFixture.render("files", { workspace }), workspace);
    await expect(banner()).toHaveCount(0);
    await page.evaluate(() => window.workbenchStatusFixture.connection("connected"));
    for (const type of types) {
      await page.evaluate(({ type, workspace }) => window.workbenchStatusFixture.render(type, { workspace }), { type, workspace });
      const content = page.locator("[data-confirmed-content]:visible");
      await expect(content).toHaveCount(1);
      await page.evaluate(() => window.workbenchStatusFixture.connection("disconnected"));
      await page.clock.fastForward(15_000);
      await expect(banner()).toHaveCount(0);
      await expect(empty()).toHaveCount(0);
      await expect(content).toHaveCount(1);
      await noToast();
      await page.evaluate(() => window.workbenchStatusFixture.connection("connected"));
    }
    // Capture the actual file viewer, the surface in the reported restart.
    await page.evaluate(workspace => window.workbenchStatusFixture.render("files", { workspace, surface: "feature", target: "fixture.txt" }), workspace);
    await expect(page.getByText("Confirmed file content", { exact: false }).first()).toBeVisible();
    await page.evaluate(() => window.workbenchStatusFixture.connection("disconnected"));
    await page.clock.fastForward(15_000);
    await expect(banner()).toHaveCount(0);
    await screenshot("files", `${workspace}-engine-restart`, theme);
    await page.evaluate(() => window.workbenchStatusFixture.theme("dark"));
    check(`${theme} ${workspace}: startup and reconnect stay banner-free across all tabs, retain content and isolate cloud status`, true);
  }
  for (const theme of ["dark", "light"]) {
    await page.goto(`${harnessBase}/harness-workbench-status.html`);
    await page.waitForFunction(() => !!window.workbenchStatusFixture);
    await page.evaluate(theme => {
      const fixture = window.workbenchStatusFixture;
      fixture.theme(theme);
      fixture.render("files", { surface: "feature", target: "fixture.txt" });
    }, theme);
    const content = page.getByText("Confirmed file content", { exact: false }).first();
    await expect(content).toBeVisible();
    for (const state of ["setting_up", "starting", "stopping", "stopped", "failed", "archived"]) {
      await page.evaluate(state => window.workbenchStatusFixture.state(state), state);
      await expect(banner()).toHaveCount(0);
      await expect(content).toBeVisible();
      await expect(empty()).toHaveCount(0);
      if (state === "stopped") await screenshot("files", "cloud-sleeping", theme);
    }
    check(`${theme}: real cloud file content stays visible without lifecycle banners`, true);
  }
  // Every tab retains its exact-key pixels through short and prolonged gaps.
  // Observe the DOM during the interval too: a banner/icon that flashes and
  // clears before an assertion is still a regression.
  for (const type of types) {
    await page.goto(`${harnessBase}/harness-workbench-status.html`);
    await page.waitForFunction(() => !!window.workbenchStatusFixture);
    await page.evaluate((type) => window.workbenchStatusFixture.render(type, {
      target: `calm-${type}`, surface: "contract", active: true,
    }), type);
    const content = page.locator("[data-confirmed-content]:visible");
    await expect(content).toHaveCount(1);
    const originalBox = await content.boundingBox();
    await page.evaluate(() => {
      window.fixtureTransientMutations = [];
      window.fixtureTransientObserver = new MutationObserver(() => {
        const visibleBanner = [...document.querySelectorAll("[data-workbench-banner]")]
          .some((element) => !element.hidden);
        const empty = document.querySelector("[data-workbench-empty]");
        const card = document.querySelector('[data-browser-notice="frame-status"]');
        if (visibleBanner || empty || card) window.fixtureTransientMutations.push("status flash");
      });
      window.fixtureTransientObserver.observe(document.querySelector("main"), {
        subtree: true, attributes: true, childList: true,
      });
      window.workbenchStatusFixture.connection("disconnected");
    });
    await page.clock.fastForward(3_000);
    await expect(banner()).toHaveCount(0);
    await expect(empty()).toHaveCount(0);
    await expect(content).toHaveCount(1);
    expect(await content.boundingBox()).toEqual(originalBox);
    await screenshot(type, "3s-blip");
    await page.evaluate(() => window.workbenchStatusFixture.connection("connected"));
    expect(await page.evaluate(() => window.fixtureTransientMutations)).toEqual([]);
    await page.evaluate(() => window.fixtureTransientObserver.disconnect());
    // A read rejected by the same brief transport gap must not spend its
    // silent retry while offline, then flash a read banner during recovery.
    await page.evaluate(() => {
      const fixture = window.workbenchStatusFixture;
      window.fixtureGapReadCount = fixture.reads.length;
      fixture.hold(true);
      fixture.fail("Workspace transport disconnected");
    });
    await page.waitForFunction(() =>
      window.workbenchStatusFixture.reads.length > window.fixtureGapReadCount,
    );
    await page.evaluate(() => {
      const fixture = window.workbenchStatusFixture;
      fixture.connection("disconnected");
      fixture.release();
    });
    await page.clock.runFor(3_000);
    await expect(banner()).toHaveCount(0);
    await expect(content).toHaveCount(1);
    await page.evaluate(() => {
      const fixture = window.workbenchStatusFixture;
      fixture.hold(true);
      fixture.fail(null);
      fixture.connection("connected");
    });
    await expect(banner()).toHaveCount(0);
    await expect(empty()).toHaveCount(0);
    await expect(content).toHaveCount(1);
    await page.evaluate(() => window.workbenchStatusFixture.release());
    await expect(banner()).toHaveCount(0);
    await page.clock.runFor(1_600);
    await expect(banner()).toHaveCount(0);
    await page.evaluate(() => window.workbenchStatusFixture.connection("disconnected"));
    await page.clock.fastForward(15_000);
    await expect(banner()).toHaveCount(0);
    await expect(content).toHaveCount(1);
    await expect(empty()).toHaveCount(0);
    await screenshot(type, "15s-gap");
    await page.evaluate(() => window.workbenchStatusFixture.connection("connected"));
    await expect(banner()).toHaveCount(0);
    await page.evaluate(() => window.workbenchStatusFixture.connection("disconnected"));
    await page.clock.fastForward(60_000);
    await expect(banner()).toHaveCount(0);
    await expect(content).toHaveCount(1);
    await expect(empty()).toHaveCount(0);
    await screenshot(type, "60s-gap");
    await page.evaluate(() => window.workbenchStatusFixture.connection("connected"));
    await expect(banner()).toHaveCount(0);

    await page.evaluate((type) => {
      const fixture = window.workbenchStatusFixture;
      fixture.failNextReads(1);
      fixture.render(type, { target: `once-${type}` });
    }, type);
    await expect(banner()).toHaveCount(0);
    await expect(empty()).toHaveCount(0);
    await page.clock.runFor(1_600);
    await expect(content).toHaveCount(1);
    await expect(banner()).toHaveCount(0);
    await expect(empty()).toHaveCount(0);
    await screenshot(type, "read-fails-once");
    await page.evaluate((type) => {
      const fixture = window.workbenchStatusFixture;
      fixture.failNextReads(2);
      fixture.render(type, { target: `twice-${type}` });
    }, type);
    await expect(banner()).toHaveCount(0);
    await expect(empty()).toHaveCount(0);
    await page.clock.runFor(1_600);
    if (type === "browser") {
      // Nothing to show: the failure and its button fill the page instead.
      await expect(banner()).toHaveCount(0);
      await expect(statusCard()).toHaveCount(0);
      await expect(empty()).toContainText("Couldn’t load the preview");
      await expect(empty().getByRole("button", { name: "Try again" })).toHaveCount(1);
    } else {
      await expect(banner()).toContainText(`Couldn't load ${copy[type][1]}.`);
      await expect(empty()).toHaveText(copy[type][2]);
      // The frame centres its fallback inside the remaining body, including
      // Design: no icon can be pushed against the bottom by retained children.
      const frameBox = await page.locator("[data-workbench-frame]").boundingBox();
      const bannerBox = await banner().boundingBox();
      const iconBox = await empty().locator("svg").boundingBox();
      expect(iconBox.y).toBeGreaterThan(bannerBox.y + bannerBox.height);
      expect(iconBox.y + iconBox.height).toBeLessThan(frameBox.y + frameBox.height - 40);
    }
    await screenshot(type, "read-fails-twice");
    await noToast();
    check(`${type}: no connection banners at 3s, 15s or 60s; retained content and one silent read retry`, true);
  }
  for (const type of bannerTypes) {
    await page.goto(`${harnessBase}/harness-workbench-status.html?cold=1`);
    await page.waitForFunction(() => !!window.workbenchStatusFixture);
    await page.evaluate((type) => {
      const fixture = window.workbenchStatusFixture;
      fixture.state("setting_up");
      fixture.connection("disconnected");
      fixture.render(type, {
        target: `cold-${type}`,
        surface: "contract",
        active: true,
      });
    }, type);
    await expect(banner()).toHaveCount(0);
    await expect(empty()).toHaveCount(1);
    await expect(empty()).toHaveText(cloudNotReadyCopy[type]);
    await noToast();
    await screenshot(type, "setting-up");

    for (const state of ["starting", "stopping", "stopped", "archived", "failed"]) {
      await page.evaluate(
        (state) => window.workbenchStatusFixture.state(state),
        state,
      );
      await expect(banner()).toHaveCount(0);
      await expect(empty()).toHaveText(cloudNotReadyCopy[type]);
      await noToast();
      await screenshot(type, state);
    }

    // Readiness starts a cold connection interval with no initial flash.
    await pauseClock();
    await page.evaluate(() => window.workbenchStatusFixture.state("ready"));
    await expect(banner()).toHaveCount(0);
    await page.clock.fastForward(9_900);
    await expect(banner()).toHaveCount(0);
    await page.clock.fastForward(200);
    await expect(banner()).toHaveCount(0);
    await expect(empty()).toHaveText(cloudNotReadyCopy[type]);
    await noToast();
    await screenshot(type, "connecting");
    await page.clock.resume();

    await page.evaluate(() => {
      const fixture = window.workbenchStatusFixture;
      fixture.state("ready");
      fixture.connection("connected");
    });
    await expect(banner()).toHaveCount(0);
    await expect(page.locator("[data-confirmed-content]:visible")).toHaveCount(
      1,
    );
    // A cold exact target under a lost connection exercises the quiet centre.
    await pauseClock();
    await page.evaluate((type) => {
      const fixture = window.workbenchStatusFixture;
      fixture.connection("disconnected");
      fixture.render(type, { target: `reconnect-${type}` });
    }, type);
    await page.clock.fastForward(9_900);
    await expect(banner()).toHaveCount(0);
    await page.clock.fastForward(200);
    await expect(banner()).toHaveCount(0);
    await expect(empty()).toHaveCount(1);
    await expect(empty()).toHaveText(cloudNotReadyCopy[type]);
    await screenshot(type, "reconnecting");
    await page.clock.resume();
    await page.clock.fastForward(35_000);
    await expect(banner()).toHaveCount(0);
    await expect(empty()).toHaveText(cloudNotReadyCopy[type]);
    await noToast();
    await screenshot(type, "unreachable");

    // A real tab read failure still owns a stable, actionable banner. Keep
    // its retry coverage independent of the suppressed connection status.
    await page.evaluate(type => {
      const fixture = window.workbenchStatusFixture;
      fixture.fail("Content read timed out");
      fixture.connection("connected");
      fixture.render(type, { target: `retry-${type}` });
    }, type);
    await page.clock.runFor(1_600);
    await expect(banner()).toHaveCount(1);
    const before = await banner().boundingBox();
    await banner().evaluate((element) => {
      window.fixtureBannerElement = element;
      window.fixtureBannerChanges = [];
      const observer = new MutationObserver(() =>
        window.fixtureBannerChanges.push(element.hidden),
      );
      observer.observe(element, {
        attributes: true,
        attributeFilter: ["hidden"],
      });
      window.fixtureBannerObserver = observer;
    });
    const retryReads = await page.evaluate(() => {
      const fixture = window.workbenchStatusFixture;
      const reads = fixture.reads.length;
      fixture.hold(true);
      fixture.fail(null);
      return reads;
    });
    const retry = banner().getByRole("button", {
      name: `Retry loading ${copy[type][1]}`,
      exact: true,
    });
    await retry.click();
    await expect(retry).toBeDisabled();
    await expect(retry).toHaveText("Retrying…");
    await page.evaluate(() =>
      window.fixtureBannerElement.querySelector("button").click(),
    );
    expect(
      await page.evaluate(
        () => window.workbenchStatusFixture.bridge.reconnects,
      ),
    ).toBe(0);
    expect(await page.evaluate(() => window.workbenchStatusFixture.reads.length)).toBe(retryReads + 1);
    expect(
      await banner().evaluate(
        (element) => element === window.fixtureBannerElement,
      ),
    ).toBe(true);
    expect(await banner().boundingBox()).toMatchObject({
      y: before.y,
      height: before.height,
    });
    expect(
      await page.evaluate(() => window.fixtureBannerChanges.includes(true)),
    ).toBe(false);
    // Even a read that never settles releases the flight within thirty seconds.
    await page.clock.fastForward(30_000);
    await expect(retry).toBeEnabled();
    await expect(retry).toHaveText("Retry");
    expect(
      await banner().evaluate(
        (element) => element === window.fixtureBannerElement,
      ),
    ).toBe(true);
    await page.evaluate(() => window.workbenchStatusFixture.release());
    await expect(banner()).toHaveCount(0);
    await expect(empty()).toHaveCount(0);
    expect(
      await page
        .locator("[data-workbench-banner]")
        .evaluate((element) => element === window.fixtureBannerElement),
    ).toBe(true);
    await page.evaluate(() => window.fixtureBannerObserver.disconnect());

    await page.evaluate((type) => {
      const fixture = window.workbenchStatusFixture;
      fixture.fail("Error: Content read timed out");
      fixture.render(type, { target: `failure-${type}` });
    }, type);
    await page.clock.runFor(1_600);
    await expect(banner()).toHaveCount(1);
    await expect(banner()).toContainText(
      `${copy[type][0]} took too long to load.`,
    );
    await expect(empty()).toHaveText(copy[type][2]);
    await expect(empty().getByRole("button")).toHaveCount(0);
    await expect(banner().getByRole("button")).toHaveCount(1);
    await noToast();
    await screenshot(type, "load-failure");
    // Recovery comes from revalidation, without pressing Retry.
    await page.evaluate(() => window.workbenchStatusFixture.fail(null));
    await expect(banner()).toHaveCount(0);
    await page.evaluate(() =>
      window.workbenchStatusFixture.fail("Comments unavailable", true),
    );
    await page.clock.runFor(1_600);
    await expect(banner()).toContainText(`Couldn't load ${copy[type][1]}.`);
    await expect(page.locator("[data-confirmed-content]:visible")).toHaveCount(
      1,
    );
    await expect(empty()).toHaveCount(0);
    if (type === "changes") {
      await page.getByRole("button", { name: "Changes scope: Branch" }).click();
      await page
        .getByRole("menuitem", { name: "Commits", exact: true })
        .hover();
      await expect(
        page.getByRole("menuitemcheckbox", { name: "All Commits" }),
      ).toBeVisible();
      await expect(
        page.getByText("History is unavailable.", { exact: true }),
      ).toHaveCount(0);
      await expect(
        page.getByText("Comments unavailable", { exact: true }),
      ).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Retry commit history" }),
      ).toHaveCount(0);
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
    }
    await banner().getByRole("button").click();
    await expect(banner()).toHaveCount(0);
    await page.evaluate(() =>
      window.workbenchStatusFixture.fail("Comments unavailable", true),
    );
    await page.clock.runFor(1_600);
    await expect(banner()).toHaveCount(1);

    await page.evaluate((type) => {
      const fixture = window.workbenchStatusFixture;
      fixture.render(type, { active: false });
      fixture.connection("disconnected");
    }, type);
    const readsWhileHidden = await page.evaluate(
      () => window.workbenchStatusFixture.reads.length,
    );
    await page.clock.fastForward(60_000);
    expect(
      await page.evaluate(() => window.workbenchStatusFixture.reads.length),
    ).toBe(readsWhileHidden);
    await expect(
      page.locator("[data-workbench-banner] [role=status]"),
    ).toHaveAttribute("aria-live", "off");
    await page.evaluate(
      (type) => window.workbenchStatusFixture.render(type, { active: true }),
      type,
    );
    await expect(banner()).toHaveCount(0);
    check(
      `${type}: quiet cloud availability, one content-error banner, stable Retry, automatic recovery and hidden inertness`,
      true,
    );
  }

  // The Browser tab's version: quiet cloud availability, its failure as the
  // page's state or as one bottom card over content, Try again, recovery.
  {
    await page.goto(`${harnessBase}/harness-workbench-status.html?cold=1`);
    await page.waitForFunction(() => !!window.workbenchStatusFixture);
    await page.evaluate(() => {
      const fixture = window.workbenchStatusFixture;
      fixture.state("setting_up");
      fixture.connection("disconnected");
      fixture.render("browser", { target: "cold-browser", surface: "contract", active: true });
    });
    await expect(banner()).toHaveCount(0);
    await expect(statusCard()).toHaveCount(0);
    await expect(empty()).toHaveText(cloudNotReadyCopy.browser);
    await page.evaluate(() => {
      const fixture = window.workbenchStatusFixture;
      fixture.state("ready");
      fixture.connection("connected");
    });
    await expect(page.locator("[data-confirmed-content]:visible")).toHaveCount(1);

    await page.evaluate(() => {
      const fixture = window.workbenchStatusFixture;
      fixture.fail("Error: Content read timed out");
      fixture.render("browser", { target: "failure-browser" });
    });
    await page.clock.runFor(1_600);
    await expect(banner()).toHaveCount(0);
    await expect(statusCard()).toHaveCount(0);
    await expect(empty()).toContainText("The preview took too long to load");
    await expect(empty().getByRole("button")).toHaveCount(1);
    await noToast();
    await screenshot("browser", "load-failure");
    await page.evaluate(() => window.workbenchStatusFixture.fail(null));
    await expect(empty()).toHaveCount(0);

    // Over confirmed content the failure is a card at the bottom.
    await page.evaluate(() => window.workbenchStatusFixture.fail("Comments unavailable", true));
    await page.clock.runFor(1_600);
    await expect(statusCard()).toHaveCount(1);
    await expect(statusCard()).toContainText("Couldn’t load the preview");
    await expect(statusCard().locator("[role=alert]")).toHaveCount(1);
    await expect(page.locator("[data-confirmed-content]:visible")).toHaveCount(1);
    await expect(empty()).toHaveCount(0);
    // Measured once the 8px rise has finished: 12px above the tab's bottom.
    await statusCard().evaluate((element) =>
      Promise.all(element.getAnimations().map((animation) => animation.finished)),
    );
    const frameBox = await page.locator("[data-workbench-frame]").boundingBox();
    const cardBox = await statusCard().boundingBox();
    expect(Math.round(frameBox.y + frameBox.height - (cardBox.y + cardBox.height))).toBe(12);
    await screenshot("browser", "content-error-card");
    await page.evaluate(() => {
      const fixture = window.workbenchStatusFixture;
      fixture.fail(null);
      fixture.hold(true);
    });
    const tryAgain = statusCard().getByRole("button", { name: "Try again" });
    await tryAgain.click();
    await page.evaluate(() => window.workbenchStatusFixture.release());
    await expect(statusCard()).toHaveCount(0);

    // Closing the card keeps it closed until the status says something else.
    await page.evaluate(() => window.workbenchStatusFixture.fail("Comments unavailable", true));
    await page.clock.runFor(1_600);
    await statusCard().getByRole("button", { name: "Dismiss" }).click();
    await expect(statusCard()).toHaveCount(0);
    await page.clock.runFor(1_600);
    await expect(statusCard()).toHaveCount(0);

    // A hidden tab shows no cards.
    await page.evaluate(() => {
      const fixture = window.workbenchStatusFixture;
      fixture.render("browser", { active: false });
    });
    await expect(page.locator('[data-slot="browser-bottom-cards"]:visible')).toHaveCount(0);
    await noToast();
    check(
      "browser: quiet cloud availability, failure as page state or one bottom card, Try again, close and hidden inertness",
      true,
    );
  }

  await page.goto(`${harnessBase}/harness-workbench-status.html`);
  await page.waitForFunction(() => !!window.workbenchStatusFixture);
  await page.evaluate(() => {
    const fixture = window.workbenchStatusFixture;
    fixture.fail(
      "A long transport diagnostic with no user-facing bridge jargon",
    );
    fixture.render("files", { target: "shared", copies: 2 });
  });
  await page.clock.runFor(1_600);
  await expect(banner()).toHaveCount(2);
  await page.evaluate(() => {
    const fixture = window.workbenchStatusFixture;
    fixture.fail(null);
    fixture.hold(true);
  });
  await banner().first().getByRole("button").click();
  await expect(banner().last().getByRole("button")).toHaveText("Retrying…");
  await expect(banner().last().getByRole("button")).toBeDisabled();
  await page.evaluate(() => window.workbenchStatusFixture.release());
  await expect(banner()).toHaveCount(0);
  await page.evaluate(() => {
    const fixture = window.workbenchStatusFixture;
    fixture.fail("Old workspace error");
    fixture.render("files", { target: "old", copies: 1 });
  });
  await page.clock.runFor(1_600);
  await expect(banner()).toHaveCount(1);
  await page.evaluate(() => {
    const fixture = window.workbenchStatusFixture;
    fixture.hold(true);
    fixture.render("files", { workspace: "a", target: "late" });
  });
  await page.evaluate(() =>
    window.workbenchStatusFixture.render("files", {
      workspace: "b",
      target: "current",
    }),
  );
  await page.evaluate(() => window.workbenchStatusFixture.release());
  await expect(banner()).toHaveCount(0);
  await expect(page.locator("[data-confirmed-content]:visible")).toHaveCount(1);
  check(
    "Exact workspace/target switching isolates late failures; equivalent tabs share status and Retry",
    true,
  );

  // Portal-owned Terminal/Setup sources must follow document visibility too.
  await page.goto(`${harnessBase}/harness-workbench-status.html`);
  await page.waitForFunction(() => !!window.workbenchStatusFixture);
  await page.evaluate(() => {
    const fixture = window.workbenchStatusFixture;
    fixture.fail("Read unavailable");
    fixture.render("terminal", { target: "hidden-document", copies: 1, surface: "contract" });
  });
  await page.clock.runFor(100);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.locator("[data-workbench-banner] [role=status]")).toHaveAttribute("aria-live", "off");
  const hiddenReads = await page.evaluate(() => window.workbenchStatusFixture.reads.length);
  await page.clock.fastForward(5_000);
  expect(await page.evaluate(() => window.workbenchStatusFixture.reads.length)).toBe(hiddenReads);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.clock.runFor(1_600);
  await expect(banner()).toContainText("Couldn't load the terminal.");
  check("Portal-owned Terminal/Setup sources stop silent retry timers while the document is hidden", true);

  await page.goto(`${harnessBase}/harness-workbench-status.html`);
  await page.waitForFunction(() => !!window.workbenchStatusFixture);
  await page.evaluate(() => {
    const fixture = window.workbenchStatusFixture;
    fixture.failNextReads(1);
    fixture.render("terminal", { target: "hidden-flight", surface: "contract" });
  });
  await page.clock.runFor(100);
  await page.evaluate(() => window.workbenchStatusFixture.hold(true));
  await page.clock.runFor(1_500);
  const inFlightReads = await page.evaluate(() => window.workbenchStatusFixture.reads.length);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.clock.fastForward(200);
  expect(await page.evaluate(() => window.workbenchStatusFixture.reads.length)).toBe(inFlightReads);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(banner()).toHaveCount(0);
  await expect(empty()).toHaveCount(0);
  await page.evaluate(() => window.workbenchStatusFixture.release());
  await expect(page.locator("[data-confirmed-content]:visible")).toHaveCount(1);
  await expect(banner()).toHaveCount(0);
  expect(await page.evaluate(() => window.workbenchStatusFixture.reads.length)).toBe(inFlightReads);
  check("An in-flight silent retry stays quiet across document hiding and reveal without a second request", true);

  for (const kind of ["connect", "open"]) {
    await page.goto(`${harnessBase}/harness-workbench-status.html`);
    await page.waitForFunction(() => !!window.workbenchStatusFixture);
    // A failed admission can coexist with a still-connected older peer.
    await page.evaluate(
      (kind) => window.workbenchStatusFixture.connectFailure(kind),
      kind,
    );
    await expect(banner()).toHaveCount(0);
    await expect(page.locator("[data-sonner-toast]")).toHaveCount(1);
    await expect(page.locator("[data-confirmed-content]:visible")).toHaveCount(1);
    await page.evaluate((kind) => {
      const fixture = window.workbenchStatusFixture;
      fixture.connection("disconnected");
      fixture.connectFailure(kind);
    }, kind);
    await expect(banner()).toHaveCount(0);
    await expect(page.locator("[data-sonner-toast]")).toHaveCount(1);
    await page.evaluate(() =>
      window.workbenchStatusFixture.render("files", { active: false }),
    );
    await expect(banner()).toHaveCount(0);
    await expect(page.locator("[data-sonner-toast]")).toContainText(
      kind === "connect"
        ? "Couldn't connect to this cloud workspace"
        : "Couldn't open this cloud workspace",
    );
    await page.evaluate(() =>
      window.workbenchStatusFixture.render("files", { active: true }),
    );
    await page.clock.fastForward(1_000);
    await expect(banner()).toHaveCount(0);
    await expect(page.locator("[data-sonner-toast]")).toHaveCount(1);
    await page.evaluate(() =>
      window.workbenchStatusFixture.connection("connected"),
    );
    await expect(banner()).toHaveCount(0);
    await page.evaluate(() =>
      window.workbenchStatusFixture.render("files", { active: false }),
    );
    await noToast();
  }
  check(
    "Cloud connect/open failures keep their original toast across visible and hidden tabs, without a banner",
    true,
  );

  // Use the prior connected fixture for the narrow layout below.
  await page.evaluate(() =>
    window.workbenchStatusFixture.render("files", {
      active: true,
      workspace: "b",
    }),
  );

  await page.setViewportSize({ width: 240, height: 500 });
  await page.evaluate(() => {
    document.documentElement.setAttribute("data-theme", "light");
    const fixture = window.workbenchStatusFixture;
    fixture.fail("Very long raw diagnostic ".repeat(30));
    fixture.render("files", { workspace: "b", target: "light-narrow" });
  });
  await page.clock.runFor(1_600);
  await expect(banner()).toHaveCount(1);
  const narrowRetry = banner().getByRole("button");
  await expect(narrowRetry).toBeVisible();
  const retryBox = await narrowRetry.boundingBox();
  expect(retryBox.x + retryBox.width).toBeLessThanOrEqual(240);
  // One 32px banner row: a long message truncates to one line.
  await expect(banner()).toHaveCSS("height", "32px");
  await expect(banner().locator("[role=status] .truncate")).toHaveCSS(
    "text-overflow",
    "ellipsis",
  );
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(() => {
    window.workbenchStatusFixture.fail(null);
    window.workbenchStatusFixture.state("setting_up");
  });
  await expect(banner()).toHaveCount(0);
  await expect(page.locator("[data-workbench-banner] svg")).toHaveCSS("animation-name", "none");
  await screenshot("files", "setting-up-narrow", "light");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  check(
    "Narrow Light layout keeps the action visible, keeps copy to one row, and respects reduced motion",
    true,
  );

  // Exercise actual feature adapters, in addition to the exhaustive frame contract.
  await page.setViewportSize({ width: 460, height: 650 });
  for (const type of ["files", "design", "review"]) {
    await page.goto(`${harnessBase}/harness-workbench-status.html`);
    await page.waitForFunction(() => !!window.workbenchStatusFixture);
    await page.evaluate((type) => {
      const fixture = window.workbenchStatusFixture;
      // A Cloud Design tab mounts its editor only for its current owner once its VM serves the
      // engine, so the shared Design editor's own reads run on a Local worktree. A failure
      // belongs to the selected folder: select it before the feature mounts.
      const placement = type === "design" ? { workspace: "local" } : {};
      if (type === "design") fixture.render(type, placement);
      fixture.fail("Content read timed out");
      fixture.render(type, { target: `real-${type}`, surface: "feature", ...placement });
    }, type);
    await page.clock.runFor(1_600);
    await expect(banner()).toHaveCount(1);
    await expect(empty()).toHaveCount(1);
    await expect(empty()).toHaveText(
      type === "files" ? "Retry to load this file." : copy[type][2],
    );
    await expect(banner()).toContainText(
      type === "files"
        ? "This file took too long to load."
        : `${copy[type][0]} took too long to load.`,
    );
    await expect(
      page.getByText("No Design directory available.", {
        exact: true,
      }),
    ).not.toBeVisible();
    if (type === "review") {
      // The rows the workspace knows stay above the banner: repository and
      // number, the branches, and the sections without counts.
      const known = page.locator("[data-workbench-toolbar] [data-review-header-known]");
      await expect(known).toContainText("example/fixture · #42");
      await expect(known).toContainText("main");
      await expect(known).toContainText("feature");
      await expect(
        page.locator("[data-workbench-toolbar]").getByRole("tab", { name: "Overview" }),
      ).toBeVisible();
      check("review: a failed first load keeps its known header and tabs above the banner", true);
    }
    await noToast();
    await screenshot(type, "feature-load-failure");
    await page.evaluate(async () => {
      window.workbenchStatusFixture.fail(null);
      await window.workbenchStatusFixture.refreshFeature();
    });
    await expect(banner()).toHaveCount(0);
    if (type === "design") {
      await expect(
        page.getByRole("button", {
          name: "Create design directory",
          exact: true,
        }),
      ).toBeVisible();
      // Design's own glyph is the pen; Frame is only the Frame tool (D1).
      await expect(designEmptyStateIcon(page.locator("[data-design-tab-empty]"), Pen)).toBeVisible();
      check("design: the empty Design tab shows the pen", true);
    } else
      await expect(
        page.getByText(
          type === "files" ? "Confirmed file content" : "Confirmed description",
          { exact: true },
        ),
      ).toBeVisible();
    // Confirmed feature content is preserved on subsequent exact-key failure.
    {
      await page.evaluate(async () => {
        window.workbenchStatusFixture.fail("Content read permission denied");
        await window.workbenchStatusFixture.refreshFeature();
      });
      await page.clock.runFor(1_600);
      await expect(banner()).toHaveCount(1);
      await expect(empty()).toHaveCount(0);
      await expect(type === "design"
        ? page.getByRole("button", { name: "Create design directory", exact: true })
        : page.getByText(
          type === "files" ? "Confirmed file content" : "Confirmed description",
          { exact: true },
        )
      ).toBeVisible();
      await screenshot(type, "feature-retained-content");
    }
    check(
      `${type}: real feature reads use the frame, recover truthfully, and retain confirmed content`,
      true,
    );
  }

  // A refused GitHub connection names its condition in the Review banner, with
  // Settings' own diagnosis for Local and the cloud connection for cloud, and
  // offers Settings instead of a Retry that cannot fix it.
  for (const workspace of ["local", "organization-local", "a"]) {
    await page.goto(`${harnessBase}/harness-workbench-status.html`);
    await page.waitForFunction(() => !!window.workbenchStatusFixture);
    await page.evaluate((workspace) => {
      const fixture = window.workbenchStatusFixture;
      fixture.githubNeedsReauthorization();
      fixture.render("review", { workspace, target: `github-${workspace}`, surface: "feature" });
      fixture.fail("Not signed in to GitHub", false, "NOT_AUTHENTICATED");
      return fixture.refreshFeature();
    }, workspace);
    await page.clock.runFor(1_600);
    await expect(banner()).toHaveCount(1);
    await expect(banner()).toContainText(workspace === "a"
      ? "Reconnect your cloud GitHub connection to load this pull request."
      : "This GitHub connection needs to be re-authorized.");
    await expect(banner()).not.toContainText("Couldn't load the review.");
    await expect(banner().getByRole("button", { name: "Retry loading the review" })).toHaveCount(0);
    await expect(empty()).toHaveText(unavailableCopy.review);
    await noToast();
    await screenshot("review", `github-connection-${workspace}`);
    await page.evaluate(() => {
      window.githubSettingsRequests = [];
      window.addEventListener("zeros:settings-section-requested", (event) =>
        window.githubSettingsRequests.push(event.detail.section));
    });
    await banner().getByRole("button", { name: "Open GitHub settings", exact: true }).click();
    expect(await page.evaluate(() => window.githubSettingsRequests)).toEqual(["integrations"]);
  }
  check("review: a refused GitHub connection names its condition and opens GitHub settings for Local, organization-local and cloud", true);

  // A cloud PR diff GitHub can't produce (406) is named, not a connection
  // failure: the banner offers Retry and the pull request on GitHub.
  for (const [category, message] of [
    ["too_large", "Diff too large to show."],
    ["diff_unavailable", "GitHub can't show this diff."],
  ]) {
    await page.goto(`${harnessBase}/harness-workbench-status.html`);
    await page.waitForFunction(() => !!window.workbenchStatusFixture);
    await page.evaluate((category) => {
      const fixture = window.workbenchStatusFixture;
      window.openedUrls = [];
      window.open = (url) => { window.openedUrls.push(String(url)); return null; };
      fixture.diffUnavailable(category);
      fixture.render("review", { workspace: "a", target: `diff-${category}`, surface: "feature", sub: "changes", publishedDiff: true });
      return fixture.refreshFeature();
    }, category);
    await page.clock.runFor(1_600);
    await expect(banner()).toHaveCount(1);
    await expect(banner()).toContainText(message);
    await expect(banner()).not.toContainText("Couldn't load the review.");
    await expect(empty()).toHaveText("View the changes on GitHub.");
    await noToast();
    await screenshot("review", `diff-${category}`);
    await banner().getByRole("button", { name: "Open on GitHub", exact: true }).click();
    expect(await page.evaluate(() => window.openedUrls)).toEqual(["https://github.com/example/fixture/pull/42"]);
    await banner().getByRole("button", { name: "Retry loading the review", exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.workbenchStatusFixture.retriedDiffs.length)).toBe(1);
  }
  check("review: a cloud diff GitHub can't produce is named, opens on GitHub and keeps Retry", true);

  // R11-3: while GitHub's read after a push is in flight, cloud Commits shows
  // one placeholder row at a commit row's height on top of the older rows.
  // Counts move with the real row only; nothing above the list moves. Local
  // Review is unchanged.
  await page.setViewportSize({ width: 760, height: 550 });
  // These commits sit up to 41 minutes before the page clock, which runs ahead
  // of real time by now: near midnight they would split into Today and Yesterday.
  await page.clock.setSystemTime(await page.evaluate(() => new Date().setHours(12, 0, 0, 0)));
  for (const workspace of ["a", "local"]) {
    await page.goto(`${harnessBase}/harness-workbench-status.html`);
    await page.waitForFunction(() => !!window.workbenchStatusFixture);
    await page.evaluate((workspace) => {
      const fixture = window.workbenchStatusFixture;
      const commit = (sha, message, minutes) => ({ sha: sha.repeat(40), abbreviatedSha: sha.repeat(7), message,
        authorName: "Zeros Agent", authorLogin: null, authorAvatarUrl: null, date: Date.now() - minutes * 60_000,
        coAuthors: [], additions: 4, deletions: 1, changedFiles: 1 });
      window.incomingCommits = { older: [commit("c", "B14: cache parsed config between runs", 3),
        commit("b", "B12: add retry to the flaky upload test", 17), commit("a", "B9: split the report writer", 41)],
        pushed: commit("d", "A11: handle empty config sections", 1) };
      fixture.commits(window.incomingCommits.older);
      fixture.render("review", { workspace, target: `incoming-${workspace}`, surface: "feature", sub: "commits" });
    }, workspace);
    const rows = page.locator("[data-review-commit]");
    const incoming = page.locator("[data-review-commit-incoming]");
    const commitsTab = page.locator("[data-workbench-toolbar]").getByRole("tab", { name: /Commits/ });
    const today = page.getByRole("region", { name: "Today" }).locator(".tabular-nums").first();
    await expect(rows).toHaveCount(3);
    await expect(commitsTab).toContainText("3");
    const header = await today.boundingBox();
    const rowHeight = (await rows.first().boundingBox()).height;
    await page.evaluate(() => window.workbenchStatusFixture.push());
    if (workspace === "a") {
      await expect(incoming).toHaveCount(1);
      await expect(incoming).toHaveAttribute("aria-busy", "true");
      await expect(incoming).toHaveText("");
      expect((await incoming.boundingBox()).height).toBe(rowHeight);
      expect(await today.boundingBox()).toEqual(header);
      await expect(rows).toHaveCount(3);
      await expect(today).toHaveText("3");
      await expect(commitsTab).toContainText("3");
      await screenshot("review", "commit-incoming");
    } else {
      await page.clock.runFor(100);
      await expect(incoming).toHaveCount(0);
    }
    await page.evaluate(() => window.workbenchStatusFixture.land([window.incomingCommits.pushed, ...window.incomingCommits.older]));
    await expect(rows).toHaveCount(4);
    await expect(incoming).toHaveCount(0);
    await expect(today).toHaveText("4");
    await expect(commitsTab).toContainText("4");
  }
  await page.setViewportSize({ width: 460, height: 650 });
  check("review: a cloud push shows one placeholder commit row until GitHub answers; Local unchanged", true);

  // The real iframe source owns content confirmation, rather than admission.
  await page.goto(`${harnessBase}/harness-workbench-status.html`);
  await page.waitForFunction(() => !!window.workbenchStatusFixture);
  let releasePreview;
  const heldPreview = new Promise((resolve) => {
    releasePreview = resolve;
  });
  await page.route("http://status-preview.invalid/**", async (route) => {
    await heldPreview;
    await route.fulfill({
      contentType: "text/html",
      body: "<p>Confirmed preview content</p>",
    });
  });
  await page.evaluate(() =>
    window.workbenchStatusFixture.render("browser", {
      surface: "feature",
      target: "real-browser",
    }),
  );
  await expect(page.locator("iframe")).toHaveAttribute(
    "src",
    "http://status-preview.invalid/real-browser",
  );
  await page.clock.fastForward(31_000);
  await expect(banner()).toHaveCount(0);
  await expect(empty()).toHaveCount(0);
  await page.clock.runFor(1_600);
  await page.clock.fastForward(31_000);
  // No preview yet: the page area names the failure and offers Try again.
  await expect(banner()).toHaveCount(0);
  await expect(empty()).toContainText("The preview took too long to load");
  await noToast();
  await screenshot("browser", "feature-load-failure");
  const previewRetry = empty().getByRole("button", { name: "Try again" });
  await previewRetry.click();
  releasePreview();
  await expect(empty()).toHaveCount(0);
  await expect(statusCard()).toHaveCount(0);
  await expect(
    page.frameLocator("iframe").getByText("Confirmed preview content"),
  ).toBeVisible();
  await page.locator("iframe").dispatchEvent("error");
  await expect(banner()).toHaveCount(0);
  await expect(empty()).toHaveCount(0);
  await expect(
    page.frameLocator("iframe").getByText("Confirmed preview content"),
  ).toBeVisible();
  await page.locator("iframe").dispatchEvent("load");
  await expect(banner()).toHaveCount(0);
  await noToast();
  await page.unroute("http://status-preview.invalid/**");
  check(
    "browser: real iframe timeout and retry recover, while warm failures retain the confirmed preview",
    true,
  );
}
