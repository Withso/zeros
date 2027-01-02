import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import {
  chromium,
  expect as browserExpect,
  type Browser,
  type Page,
} from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";

let browser: Browser;
let server: ViteDevServer;
let listener: Server;
let origin: string;
type ChangesDiffScrollWindow = Window & {
  changesDiffScrollFixture: {
    fixtureCase: "markerless" | "marked";
    heldRowText: string;
    heldLine: string;
    readStarted: Promise<void>;
    releaseRead: () => void;
    constrainConflictCodeWidthForSixRows: () => void;
    selectedPath: string;
    activateRead: () => void;
    recordEvent: (event: string) => void;
    events: () => Array<{ sequence: number; event: string; scrollTop: number | null }>;
    requestSelectedNavigation: () => void;
    snapshotGeometry: () => GeometrySnapshot;
  };
  scrollSamples: Array<{
    scrollTop?: number;
    anchorOffset?: number | null;
    anchorFileKey?: string;
    anchorSide?: string;
    anchorLine?: string | null;
    anchorVisible?: boolean;
    wrappedRows?: number;
    fontsReady?: boolean;
  }>;
  sampleScrollFrames: boolean;
};

function observeBrowserErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) =>
    errors.push(`pageerror: ${error.stack ?? error.message}`),
  );
  page.on("console", (message) => {
    if (message.type() === "error")
      errors.push(
        `console: ${message.text()} ${JSON.stringify(message.location())}`,
      );
  });
  return errors;
}

async function browserFailureState(page: Page, errors: string[]) {
  const state = await page.evaluate(() => {
    const fixture = (window as unknown as ChangesDiffScrollWindow)
      .changesDiffScrollFixture;
    const conflict = document.querySelector<HTMLElement>(
      '[data-changes-conflict-path="A-L12-Expanded.md"]',
    );
    return {
      events: fixture.events(),
      selectedPath: fixture.selectedPath,
      busy: conflict?.getAttribute("aria-busy") ?? null,
      geometry: fixture.snapshotGeometry(),
      text: document.body.innerText.slice(-2000),
    };
  });
  return { errors, state };
}

type GeometrySnapshot = {
  items: Array<{ path: string; representation: string }>;
  anchor: {
    fileKey: string;
    side: string;
    line: string | null;
    offset: number | null;
    offsetBelowStickyHeader: number | null;
    visibleBelowStickyHeader: boolean;
    rowCountAbove: number;
    mountedRowsAbove: number;
    virtualPrefixRowsAbove: number;
  };
  wrappedContext: {
    styleWidth: string | null;
    visualRows: number;
  };
};

async function captureGeometry(page: Page): Promise<GeometrySnapshot> {
  return page.evaluate(
    () =>
      (window as unknown as ChangesDiffScrollWindow)
        .changesDiffScrollFixture.snapshotGeometry(),
  );
}

beforeAll(async () => {
  listener = createHttpServer();
  server = await createServer({
    mode: "ui-smoke",
    logLevel: "error",
    cacheDir: path.resolve("node_modules/.vite-changes-diff-scroll-test"),
    define: {
      "import.meta.env.VITE_CONTROL_PLANE_URL": JSON.stringify(
        "https://api.example.test",
      ),
    },
    server: { middlewareMode: true, watch: null, hmr: { server: listener } },
  });
  listener.on("request", server.middlewares);
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => {
      listener.off("error", reject);
      resolve();
    });
  });
  origin = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  browser = await chromium.launch();
  // The first load compiles the whole page, which can take more than half a minute on a busy runner.
  const page = await browser.newPage();
  await page.goto(`${origin}/apps/desktop/src/renderer/harnesses/harness-changes-diff-scroll.html`, { timeout: 150_000 });
  await page.close();
}, 180_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (listener?.listening)
    await new Promise<void>((resolve, reject) => {
      listener.close((error) => (error ? reject(error) : resolve()));
    });
});

it.each(["markerless", "marked"] as const)(
  "keeps visible line 14 anchored for the %s conflict read",
  async (fixtureCase) => {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1088 }, deviceScaleFactor: 1 });
    const pageErrors = observeBrowserErrors(page);
    try {
      await page.route("https://**", (route) => route.abort());
      await page.goto(`${origin}/apps/desktop/src/renderer/harnesses/harness-changes-diff-scroll.html?case=${fixtureCase}&preposition=1`);
      const scroller = page.locator('[aria-label^="Changes diff."] > div').first();
      await browserExpect(scroller).toBeVisible({ timeout: 60_000 });
      // The blank rows can mount before any text requests the diff font.
      // Load it before positioning against the six-row wrap.
      await page.evaluate(async () => {
        await document.fonts.load('12px "Geist Mono Variable"');
        await document.fonts.ready;
      });
      await page.evaluate(
        () =>
          (window as unknown as ChangesDiffScrollWindow).changesDiffScrollFixture
            .constrainConflictCodeWidthForSixRows(),
      );
      await page.waitForFunction(() => {
        const roots: Array<Document | ShadowRoot> = [document];
        for (let index = 0; index < roots.length; index++)
          for (const element of Array.from(roots[index].querySelectorAll<HTMLElement>("*")))
            if (element.shadowRoot) roots.push(element.shadowRoot);
        return roots.some((root) => root.querySelector("[data-line]"));
      }, { timeout: 8_000 });
      const positioned = await page.evaluate(() => {
        const fixture = (window as unknown as ChangesDiffScrollWindow).changesDiffScrollFixture;
        const roots: Array<Document | ShadowRoot> = [document];
        for (let index = 0; index < roots.length; index++)
          for (const element of Array.from(roots[index].querySelectorAll<HTMLElement>("*")))
            if (element.shadowRoot) roots.push(element.shadowRoot);
        const pane = document.querySelector('[aria-label^="Changes diff."]') as HTMLElement;
        const paneRect = pane.getBoundingClientRect();
        const node = roots
          .flatMap((root) => Array.from(root.querySelectorAll<HTMLElement>("*")))
          .find((element) => {
            const style = getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            return (
              style.overflowY === "auto" &&
              element.scrollHeight > element.clientHeight &&
              Math.abs(rect.height - paneRect.height) < 1 &&
              Math.abs(rect.top - paneRect.top) < 1
            );
          });
        if (!node) throw new Error("Scrollable Changes pane was not found");
        const line = roots
          .flatMap((root) => Array.from(root.querySelectorAll<HTMLElement>('[data-line="14"]')))
          .find((element) => !element.textContent?.trim());
        if (!line) throw new Error("Blank fixture line 14 was not rendered before read start");
        node.scrollTop += line.getBoundingClientRect().top - node.getBoundingClientRect().top - 50.64;
        fixture.recordEvent("test.programmatic-position-line-14");
        return fixture.snapshotGeometry() as GeometrySnapshot;
      });
      expect(positioned.anchor.line).toBe("14");
      expect(positioned.anchor.fileKey).toBe("A-L12-Expanded.md");
      expect(positioned.anchor.side).toBe("new");
      expect(positioned.anchor.visibleBelowStickyHeader).toBe(true);
      expect(positioned.anchor.offset).toBeCloseTo(50.64, 0);
      await scroller.evaluate((list) => {
        const fixtureWindow = window as unknown as ChangesDiffScrollWindow;
        fixtureWindow.scrollSamples = [];
        fixtureWindow.sampleScrollFrames = true;
        const sample = () => {
          if (!fixtureWindow.sampleScrollFrames) return;
          const geometry = fixtureWindow.changesDiffScrollFixture.snapshotGeometry();
          fixtureWindow.scrollSamples.push({
            anchorOffset: geometry.anchor.offset,
            anchorFileKey: geometry.anchor.fileKey,
            anchorSide: geometry.anchor.side,
            anchorLine: geometry.anchor.line,
            anchorVisible: geometry.anchor.visibleBelowStickyHeader,
            wrappedRows: geometry.wrappedContext.visualRows,
            fontsReady: document.fonts.status === "loaded" && document.fonts.check('12px "Geist Mono Variable"'),
            scrollTop: list.scrollTop,
          });
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      });
      await page.evaluate(() => (window as unknown as ChangesDiffScrollWindow).changesDiffScrollFixture.activateRead());
      await page.evaluate(async () => await (window as unknown as ChangesDiffScrollWindow).changesDiffScrollFixture.readStarted);
      const before = await captureGeometry(page);
      const eventsBeforeRelease = await page.evaluate(() => (window as unknown as ChangesDiffScrollWindow).changesDiffScrollFixture.events());
      expect(eventsBeforeRelease.findIndex((event) => event.event === "test.programmatic-position-line-14")).toBeLessThan(eventsBeforeRelease.findIndex((event) => event.event === "harness.publish-conflicted-status"));
      expect(eventsBeforeRelease.findIndex((event) => event.event === "harness.publish-conflicted-status")).toBeLessThan(eventsBeforeRelease.findIndex((event) => event.event === "bridge.file.read.start"));
      expect(before.anchor.line).toBe("14");
      expect(before.anchor.visibleBelowStickyHeader).toBe(true);
      expect(before.anchor.offset).toBeCloseTo(positioned.anchor.offset ?? Number.NaN, 0);
      await page.evaluate(() => (window as unknown as ChangesDiffScrollWindow).changesDiffScrollFixture.releaseRead());
      const heldText = await page.evaluate(() => (window as unknown as ChangesDiffScrollWindow).changesDiffScrollFixture.heldRowText);
      const conflict = page.locator('[data-changes-conflict-path="A-L12-Expanded.md"]');
      await browserExpect(conflict).not.toHaveAttribute("aria-busy", "true", { timeout: 60_000 });
      try {
        await browserExpect(page.getByText(heldText, { exact: true })).toBeAttached({ timeout: 8_000 });
      } catch (failure) {
        console.error(
          `Conflict render diagnostics ${fixtureCase}`,
          JSON.stringify(await browserFailureState(page, pageErrors)),
        );
        throw failure;
      }
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      // On a busy machine the whole read fits between two frames; the comparison below wants a third.
      await page.waitForFunction(() => (window as unknown as ChangesDiffScrollWindow).scrollSamples.length > 2);
      const after = await captureGeometry(page);
      await page.evaluate(() => {
        (window as unknown as ChangesDiffScrollWindow).sampleScrollFrames = false;
      });
      const scrollSamples = await page.evaluate(
        () => (window as unknown as ChangesDiffScrollWindow).scrollSamples,
      );
      expect(after.wrappedContext.styleWidth).toBe("360px");
      expect(after.wrappedContext.visualRows).toBeCloseTo(6, 1);
      expect(scrollSamples.length).toBeGreaterThan(2);
      const invalidAnchorFrames = scrollSamples.filter(
        (sample) =>
          sample.anchorFileKey !== before.anchor.fileKey ||
          sample.anchorSide !== before.anchor.side ||
          sample.anchorLine !== before.anchor.line ||
          !sample.anchorVisible ||
          Math.abs(
            (sample.anchorOffset ?? Number.NaN) -
              (before.anchor.offset ?? Number.NaN),
          ) > 1,
      );
      expect(
        invalidAnchorFrames,
        `line 14 moved or disappeared between frames: ${JSON.stringify(invalidAnchorFrames)}`,
      ).toEqual([]);
      expect(after.anchor.line).toBe("14");
      expect(after.anchor.fileKey).toBe(before.anchor.fileKey);
      expect(after.anchor.side).toBe(before.anchor.side);
      expect(before.anchor.rowCountAbove).toBe(13);
      expect(before.anchor.virtualPrefixRowsAbove).toBe(0);
      expect(after.anchor.rowCountAbove).toBe(fixtureCase === "markerless" ? 15 : 13);
      expect(after.anchor.mountedRowsAbove + after.anchor.virtualPrefixRowsAbove).toBe(after.anchor.rowCountAbove);
      expect(Math.abs((after.anchor.offset ?? Number.NaN) - (before.anchor.offset ?? Number.NaN))).toBeLessThanOrEqual(1);
    } finally {
      await page.close();
    }
  },
  90_000,
);

it(
  "preserves wheel intent while the Local markerless conflict diff resolves",
  async () => {
    const page = await browser.newPage({
      viewport: { width: 1600, height: 1088 },
      deviceScaleFactor: 1,
    });
    const pageErrors = observeBrowserErrors(page);
    try {
      await page.route("https://**", (route) => route.abort());
      await page.goto(
        `${origin}/apps/desktop/src/renderer/harnesses/harness-changes-diff-scroll.html`,
      );
      await page.evaluate(async () => {
        await document.fonts.ready;
        await document.fonts.load('12px "Geist Mono Variable"');
      });
      const scroller = page
        .locator('[aria-label^="Changes diff."] > div')
        .first();
      await browserExpect(scroller).toBeVisible({ timeout: 60_000 });
      await page.evaluate(
        async () =>
          await (window as unknown as ChangesDiffScrollWindow)
            .changesDiffScrollFixture.readStarted,
      );

      const before = await scroller.evaluate((node) => {
        const element = node as HTMLElement;
        return {
          clientHeight: element.clientHeight,
          scrollHeight: element.scrollHeight,
          scrollTop: element.scrollTop,
          scaffoldHeight:
            element.firstElementChild?.getBoundingClientRect().height ?? 0,
          maxScroll: element.scrollHeight - element.clientHeight,
        };
      });
      expect(before.clientHeight).toBe(972);
      expect(before.maxScroll).toBe(248);
      expect(
        await page.evaluate(
          () =>
            (window as unknown as ChangesDiffScrollWindow)
              .changesDiffScrollFixture.selectedPath,
        ),
      ).toBe("B-L12-Anchor.txt");

      const box = await scroller.boundingBox();
      expect(box).not.toBeNull();
      await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
      if (before.scrollTop > 0) {
        await page.mouse.wheel(0, -Math.ceil(before.scrollTop));
        await browserExpect
          .poll(() => scroller.evaluate((node) => (node as HTMLElement).scrollTop))
          .toBe(0);
      }
      await page.mouse.wheel(0, 172);
      await browserExpect
        .poll(() => scroller.evaluate((node) => (node as HTMLElement).scrollTop))
        .toBe(172);
      await page.mouse.wheel(0, 40);
      await browserExpect
        .poll(() => scroller.evaluate((node) => (node as HTMLElement).scrollTop))
        .toBe(212);
      await page.mouse.wheel(0, 40);
      await browserExpect
        .poll(() => scroller.evaluate((node) => (node as HTMLElement).scrollTop))
        .toBe(248);
      await page.evaluate(() =>
        (window as unknown as ChangesDiffScrollWindow).changesDiffScrollFixture
          .recordEvent("test.user-wheel-settled-248"),
      );
      const userIntentScrollTop = await scroller.evaluate(
        (node) => (node as HTMLElement).scrollTop,
      );
      const conflict = page.locator(
        '[data-changes-conflict-path="A-L12-Expanded.md"]',
      );
      await browserExpect(conflict).toBeVisible();
      const visibleAtRelease = await conflict.evaluate((node) => {
        const scroller = node.closest(
          '[aria-label^="Changes diff."] > div',
        ) as HTMLElement;
        const itemRect = node.getBoundingClientRect();
        const viewportRect = scroller.getBoundingClientRect();
        return (
          itemRect.bottom > viewportRect.top &&
          itemRect.top < viewportRect.bottom &&
          scroller.scrollTop === 248
        );
      });
      expect(visibleAtRelease).toBe(true);

      await page.evaluate(() => {
        const fixtureWindow = window as unknown as ChangesDiffScrollWindow;
        const scroller = document.querySelector(
          '[aria-label^="Changes diff."] > div',
        ) as HTMLElement;
        fixtureWindow.scrollSamples = [];
        fixtureWindow.sampleScrollFrames = true;
        const sample = () => {
          if (!fixtureWindow.sampleScrollFrames) return;
          fixtureWindow.scrollSamples.push({
            scrollTop: scroller.scrollTop,
          });
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      });
      await page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
      );
      await page.evaluate(() =>
        (window as unknown as ChangesDiffScrollWindow)
          .changesDiffScrollFixture.releaseRead(),
      );
      await browserExpect(conflict).not.toHaveAttribute("aria-busy", "true", {
        timeout: 60_000,
      });
      try {
        await browserExpect
          .poll(
            async () =>
              (await captureGeometry(page)).items.find(
                (item) => item.path === "A-L12-Expanded.md",
              )?.representation,
            { timeout: 60_000 },
          )
          .toBe("data-diff");
      } catch (failure) {
        console.error(
          "Wheel intent confirmed-representation diagnostics",
          JSON.stringify(await browserFailureState(page, pageErrors)),
        );
        throw failure;
      }
      await browserExpect
        .poll(
          () =>
            scroller.evaluate((node, baselineTail) => {
              const element = node as HTMLElement;
              const tail =
                element.scrollHeight -
                (element.firstElementChild?.getBoundingClientRect().height ?? 0);
              return Math.abs(tail - baselineTail);
            }, before.scrollHeight - before.scaffoldHeight),
          { timeout: 60_000 },
        )
        .toBeLessThanOrEqual(1);
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      await page.evaluate(() => {
        (window as unknown as ChangesDiffScrollWindow).sampleScrollFrames = false;
      });
      const scrollSamples = await page.evaluate(
        () => (window as unknown as ChangesDiffScrollWindow).scrollSamples,
      );
      expect(scrollSamples.length).toBeGreaterThan(0);
      const samplesKeptUserIntent = scrollSamples.every(
        (sample) =>
          sample.scrollTop !== undefined &&
          sample.scrollTop >= userIntentScrollTop - 1,
      );

      const after = await scroller.evaluate((node) => {
        const element = node as HTMLElement;
        return {
          clientHeight: element.clientHeight,
          scrollHeight: element.scrollHeight,
          scrollTop: element.scrollTop,
          scaffoldHeight:
            element.firstElementChild?.getBoundingClientRect().height ?? 0,
        };
      });
      expect(
        Math.abs(
          after.scrollHeight -
            after.scaffoldHeight -
            (before.scrollHeight - before.scaffoldHeight),
        ),
        `trailing layout after read: ${JSON.stringify({ before, after })}`,
      ).toBeLessThanOrEqual(1);
      const events = await page.evaluate(
        () =>
          (window as unknown as ChangesDiffScrollWindow).changesDiffScrollFixture
            .events(),
      );
      const readStartIndex = events.findIndex(
        (event) => event.event === "bridge.file.read.start",
      );
      const wheelIndex = events.findIndex(
        (event) => event.event === "test.user-wheel-settled-248",
      );
      const releaseIndex = events.findIndex(
        (event) => event.event === "bridge.file.read.release",
      );
      expect(readStartIndex).toBeGreaterThanOrEqual(0);
      expect(readStartIndex).toBeLessThan(wheelIndex);
      expect(wheelIndex).toBeLessThan(releaseIndex);
      expect(
        samplesKeptUserIntent,
        `wheel intent was overridden in requestAnimationFrame samples: ${JSON.stringify({ userIntentScrollTop, scrollSamples })}`,
      ).toBe(true);
      expect(after.scrollTop).toBeGreaterThanOrEqual(userIntentScrollTop - 1);
    } finally {
      await page.close();
    }
  },
  90_000,
);

it(
  "preserves explicit B navigation while the Local read is pending",
  async () => {
    const page = await browser.newPage({
      viewport: { width: 1600, height: 1088 },
      deviceScaleFactor: 1,
    });
    try {
      await page.route("https://**", (route) => route.abort());
      await page.goto(
        `${origin}/apps/desktop/src/renderer/harnesses/harness-changes-diff-scroll.html`,
      );
      const scroller = page
        .locator('[aria-label^="Changes diff."] > div')
        .first();
      await browserExpect(scroller).toBeVisible({ timeout: 60_000 });
      await page.evaluate(
        async () =>
          await (window as unknown as ChangesDiffScrollWindow)
            .changesDiffScrollFixture.readStarted,
      );
      const before = await scroller.evaluate((node) => {
        const element = node as HTMLElement;
        return {
          clientHeight: element.clientHeight,
          maxScroll: element.scrollHeight - element.clientHeight,
          scrollTop: element.scrollTop,
        };
      });
      expect(before.clientHeight).toBe(972);
      expect(before.maxScroll).toBe(248);
      expect(
        await page.evaluate(
          () =>
            (window as unknown as ChangesDiffScrollWindow)
              .changesDiffScrollFixture.selectedPath,
        ),
      ).toBe("B-L12-Anchor.txt");

      const scrollerBox = await scroller.boundingBox();
      expect(scrollerBox).not.toBeNull();
      await page.mouse.move(
        scrollerBox!.x + scrollerBox!.width / 2,
        scrollerBox!.y + scrollerBox!.height / 2,
      );
      if (before.scrollTop > 0) {
        await page.mouse.wheel(0, -Math.ceil(before.scrollTop));
        await browserExpect
          .poll(() => scroller.evaluate((node) => (node as HTMLElement).scrollTop))
          .toBe(0);
      }
      await page.mouse.wheel(0, 172);
      await browserExpect
        .poll(() => scroller.evaluate((node) => (node as HTMLElement).scrollTop))
        .toBe(172);
      await page.mouse.wheel(0, 40);
      await browserExpect
        .poll(() => scroller.evaluate((node) => (node as HTMLElement).scrollTop))
        .toBe(212);
      await page.mouse.wheel(0, 40);
      await browserExpect
        .poll(() => scroller.evaluate((node) => (node as HTMLElement).scrollTop))
        .toBe(248);

      await page.evaluate(() =>
        (window as unknown as ChangesDiffScrollWindow)
          .changesDiffScrollFixture.requestSelectedNavigation(),
      );
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      const conflict = page.locator(
        '[data-changes-conflict-path="A-L12-Expanded.md"]',
      );
      await browserExpect(conflict).toBeVisible();
      await browserExpect(conflict).toHaveAttribute("aria-busy", "true");
      await page.evaluate(() =>
        (window as unknown as ChangesDiffScrollWindow)
          .changesDiffScrollFixture.releaseRead(),
      );
      await browserExpect(conflict).not.toHaveAttribute("aria-busy", "true", {
        timeout: 60_000,
      });
      const selectedLine = page.getByText("L12_ANCHOR_SMALL_CONFLICT_001", {
        exact: true,
      });
      await browserExpect(selectedLine).toBeVisible({ timeout: 60_000 });
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      const [lineBox, scrollerRect, after] = await Promise.all([
        selectedLine.boundingBox(),
        scroller.boundingBox(),
        scroller.evaluate((node) => (node as HTMLElement).scrollTop),
      ]);
      expect(lineBox).not.toBeNull();
      expect(scrollerRect).not.toBeNull();
      expect(after).not.toBe(248);
      expect(lineBox!.y).toBeGreaterThanOrEqual(scrollerRect!.y);
      expect(lineBox!.y).toBeLessThan(scrollerRect!.y + scrollerRect!.height);
    } finally {
      await page.close();
    }
  },
  90_000,
);
