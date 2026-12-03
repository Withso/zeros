import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { chromium, expect as browserExpect, type Browser } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";

let browser: Browser;
let server: ViteDevServer;
let listener: Server;
let origin: string;
type ChangesDiffScrollWindow = Window & {
  changesDiffScrollFixture: {
    readStarted: Promise<void>;
    releaseRead: () => void;
    selectedPath: string;
    requestSelectedNavigation: () => void;
  };
  scrollSamples: Array<{
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
    scaffoldHeight: number;
  }>;
  sampleScrollFrames: boolean;
};

beforeAll(async () => {
  server = await createServer({
    mode: "ui-smoke",
    logLevel: "error",
    cacheDir: path.resolve("node_modules/.vite-changes-diff-scroll-test"),
    define: {
      "import.meta.env.VITE_CONTROL_PLANE_URL": JSON.stringify(
        "https://api.example.test",
      ),
    },
    server: { middlewareMode: true, hmr: false },
  });
  listener = createHttpServer(server.middlewares);
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => {
      listener.off("error", reject);
      resolve();
    });
  });
  origin = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (listener?.listening)
    await new Promise<void>((resolve, reject) => {
      listener.close((error) => (error ? reject(error) : resolve()));
    });
});

it(
  "keeps the Local markerless conflict reader at 248px when its diff resolves",
  async () => {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 1080 },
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
            scrollHeight: scroller.scrollHeight,
            clientHeight: scroller.clientHeight,
            scaffoldHeight:
              scroller.firstElementChild?.getBoundingClientRect().height ?? 0,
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
      await browserExpect(
        page.getByText("markerless result line 010", { exact: true }),
      ).toBeAttached({ timeout: 60_000 });
      await browserExpect(conflict).not.toHaveAttribute("aria-busy", "true", {
        timeout: 60_000,
      });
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
      expect(
        scrollSamples.every((sample) => sample.scrollTop === 248),
        `requestAnimationFrame scroll samples: ${JSON.stringify(scrollSamples)}`,
      ).toBe(true);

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
      expect(after.scrollTop, `real CodeView layout after read: ${JSON.stringify({ before, after })}`).toBe(248);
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
      viewport: { width: 1440, height: 1080 },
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
      const selectedLine = page.getByText("anchor line 1", { exact: true });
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
