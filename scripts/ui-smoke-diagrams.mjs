/* global window, document, getComputedStyle, getSelection, navigator, requestAnimationFrame, cancelAnimationFrame, DOMParser */
import { expect } from "@playwright/test";

/** Mermaid blocks in the real chat and file preview (harness-diagrams.tsx):
 * drawn in a closed-off frame, over code that everything else keeps reading. */
export async function runDiagramsSmoke({ page, check, harnessBase }) {
  const errors = [], outside = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (/^(https?|wss?):$/.test(url.protocol) && url.origin !== new URL(harnessBase).origin) outside.push(request.url());
  });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const chat = page.locator(".zeros-agent-body");
  const blocks = page.locator("[data-pane-root] [data-diagram]");
  const last = blocks.last();
  const driver = (name, ...args) => page.evaluate(([name, args]) => window.diagrams[name](...args), [name, args]);
  // The first page and the library take their time on a busy machine.
  const patient = { timeout: 20_000 };
  const open = async (query) => {
    await page.goto(`${harnessBase}/harness-diagrams.html${query}`, { waitUntil: "load" });
    await expect(last).toBeVisible(patient);
  };
  const covered = (block) => block.locator("[data-diagram-picture]").evaluate((cover) => getComputedStyle(cover).visibility === "visible");
  const height = async (block) => (await block.boundingBox()).height;

  for (const query of ["?file&theme=dark", "?file&cloud&theme=light"]) {
    const name = query.includes("cloud") ? "Cloud" : "Local";
    await open(query);
    const file = page.locator("aside [data-diagram]");
    await expect(last.getByRole("img", { name: "Flowchart" })).toBeVisible(patient);
    await expect(file.getByRole("img", { name: "Flowchart" })).toBeVisible();
    check(`${name}: a finished diagram is drawn in the chat and in a file, by one closed-off frame`,
      await page.locator("iframe").evaluateAll((frames) => frames.length === 1 && frames[0].getAttribute("sandbox") === "allow-scripts"));
    const drawn = await height(last);
    await last.getByRole("button", { name: "Source" }).click();
    check(`${name}: Source shows the code in the same room`, !(await covered(last)) && await height(last) === drawn &&
      await last.getByText("A[Login page]").isVisible());
    await last.getByRole("button", { name: "Source" }).click();
    check(`${name}: Source pressed again shows the drawing`, await covered(last));

    const copied = await page.evaluate(async () => {
      const text = [...document.querySelectorAll("[data-pane-root] .zeros-md-prose p")];
      const from = text.find((p) => p.textContent.startsWith("The callback saves")), to = text.find((p) => p.textContent.startsWith("Before the fix"));
      getSelection().setBaseAndExtent(from.firstChild, 0, to.firstChild, 14);
      document.execCommand("copy");
      const [item] = await navigator.clipboard.read();
      getSelection().removeAllRanges();
      return { signIn: window.diagrams.signIn, text: await (await item.getType("text/plain")).text(), html: await (await item.getType("text/html")).text() };
    });
    check(`${name}: copying across a diagram copies its code, not the drawing or its buttons`, copied.text.includes(copied.signIn) &&
      !/Source|Expand/.test(copied.text) && !/<img|opacity: 0[^"]*"><div class="select-text/.test(copied.html), copied.text);

    await last.getByRole("button", { name: "Expand" }).click();
    const large = page.getByRole("dialog", { name: "Flowchart" });
    const picture = large.getByRole("img", { name: "Flowchart" });
    const opened = Number.parseInt(await large.getByText("%").textContent());
    // Its own size, also while the window is still opening.
    const wide = () => picture.evaluate((image) => image.offsetWidth);
    const width = await wide();
    await expect(large.getByText("%")).toHaveText(/^1\d\d%$/);
    await large.getByRole("button", { name: "Zoom in" }).click();
    const zoomed = Number.parseInt(await large.getByText("%").textContent());
    check(`${name}: Expand shows it larger and zooms in steps of 25%`, zoomed > opened && zoomed % 25 === 0 &&
      Math.abs(await wide() / width - zoomed / opened) < 0.01, `${opened}% to ${zoomed}%`);
    await page.keyboard.press("Escape");
    await expect(large).toBeHidden();
    check(`${name}: Escape closes it and leaves the chat's drawing`, await covered(last));

    if (name === "Cloud") continue;
    const seen = await page.evaluate(async () => {
      const images = [...document.querySelectorAll("[data-diagram] img")], before = images.map(({ src }) => src);
      window.diagrams.theme("light");
      let frames = 0;
      while (frames < 60 && !images.every((image, index) => image.src !== before[index] && image.complete)) {
        await new Promise(requestAnimationFrame);
        frames += 1;
      }
      return frames;
    });
    check("a theme switch reaches every drawing in view within a few frames", seen <= 3, `${seen} frames`);
    await driver("theme", "dark");

    const readme = "# Zeros web\n\n```mermaid\nsequenceDiagram\n  User->>App: Sign in\n```\n";
    await driver("edit", readme);
    await expect(file.getByRole("img", { name: "Sequence diagram" })).toBeVisible();
    await driver("edit", readme.replace("User->>App: Sign in", "User->>"));
    await expect(file.getByRole("img")).toHaveCount(0);
    check("a changed file is drawn again, or shown as code once it has a mistake", await file.getByRole("button").count() === 0 &&
      await file.getByText("User->>").isVisible());

    await page.locator(".composer-pm").click();
    await page.keyboard.press("Meta+f");
    await expect(page.getByRole("search", { name: "Find in chat" }).getByRole("textbox")).toBeFocused();
    await page.keyboard.type("Save session");
    await expect.poll(() => covered(last)).toBe(false);
    check("find counts a diagram's code once and shows it for the match", await page.locator("[data-find-count]").textContent() === "1 of 1" && await height(last) === drawn);
    await page.keyboard.press("Escape");
    await expect.poll(() => covered(last)).toBe(true);
    check("closing find brings the drawing back", true);
  }

  // High enough for all of them to be near the view at once.
  await page.setViewportSize({ width: 1440, height: 6000 });
  await open("?kinds");
  const names = ["Flowchart", "Sequence diagram", "Class diagram", "State diagram", "Entity relationship diagram", "Gantt chart", "Pie chart",
    "Mind map", "Timeline", "User journey", "Git graph", "Quadrant chart", "Chart", "How a build runs"];
  await expect.poll(() => page.locator("[data-diagram] img").evaluateAll((images) => images.map(({ alt }) => alt)), patient).toEqual(names);
  check("every kind is drawn and has a name; a mistake and a blank block stay code", await blocks.count() === names.length + 2 &&
    await page.locator("[data-diagram]").getByRole("button", { name: "Expand" }).count() === names.length);
  const inks = await page.locator("[data-diagram] img").first().evaluate((image) => {
    const drawing = new DOMParser().parseFromString(decodeURIComponent(image.src.slice(image.src.indexOf(",") + 1)), "image/svg+xml");
    return [...drawing.querySelectorAll("text")].filter((text) => text.textContent.trim()).map((text) => [text.textContent.trim(), text.style.fill]);
  });
  check("text on a box the author coloured gets a colour that reads, and other text keeps the app's",
    inks.length === 3 && inks[0][1] !== "" && inks[1][1] === "" && inks[2][1] === "", JSON.stringify(inks));

  await page.setViewportSize({ width: 1440, height: 900 });

  // A reader part way up a chat, while the agent writes a diagram below.
  await open("?many=6");
  await expect(last.getByRole("img")).toBeVisible(patient);
  await driver("prompt", "Again, please.");
  await chat.dispatchEvent("wheel", { deltaY: -100 });
  await chat.evaluate((element) => { element.scrollTop -= 200; });
  await expect(chat).toHaveAttribute("data-follows-tail", "false");
  const code = await page.evaluate(() => window.diagrams.fence(window.diagrams.signIn.replace("Login page", "Start page")));
  await page.evaluate(() => {
    const place = () => document.querySelector("[data-diagram] img")?.isConnected && [...document.querySelectorAll(".zeros-md-prose p")]
      .find((text) => text.textContent.startsWith("Before the fix")).getBoundingClientRect().top;
    window.places = [];
    const watch = () => { window.places.push(place()); window.watching = requestAnimationFrame(watch); };
    watch();
  });
  await driver("write", "Here it is:\n\n" + code.slice(0, -20));
  await page.waitForTimeout(300);
  check("a diagram still being written is code", await page.getByText("Start page").count() === 1 && await last.getByRole("img").count() === 0);
  await driver("write", code.slice(-20) + "\n\nThat is all there is to it.\n\nTell me if you want more.");
  await expect(last.getByRole("img")).toHaveCount(1);
  await driver("done");
  await page.waitForTimeout(300);
  const moved = await page.evaluate(() => { cancelAnimationFrame(window.watching); return Math.max(...window.places) - Math.min(...window.places); });
  check("it is drawn once finished, and what the reader looks at stays where it is", moved < 1, `${moved}px`);

  // Up through the older turns: each is drawn before it comes into view.
  const jumps = await chat.evaluate(async (element) => {
    const frame = () => new Promise(requestAnimationFrame), view = element.getBoundingClientRect();
    let undrawn = 0, moves = 0;
    while (element.scrollTop > 0) {
      element.scrollTop -= 160;
      await frame();
      const texts = [...document.querySelectorAll(".zeros-md-prose p")].map((text) => [text, text.getBoundingClientRect().top]).filter(([, top]) => top > view.top && top < view.bottom);
      const { scrollTop } = element;
      for (let wait = 0; wait < 5; wait++) await frame();
      if (element.scrollTop === scrollTop) moves += texts.filter(([text, top]) => Math.abs(text.getBoundingClientRect().top - top) > 1).length;
      undrawn += [...document.querySelectorAll("[data-diagram]")].filter((block) => {
        const { top, bottom } = block.getBoundingClientRect();
        return bottom > view.top && top < view.bottom && !block.querySelector("img");
      }).length;
    }
    return { undrawn, moves };
  });
  check("scrolling up meets only drawn diagrams, and no text moves by itself", jumps.undrawn === 0 && jumps.moves === 0, JSON.stringify(jumps));

  // Older turns are not in the page until they are close: their diagrams must
  // be drawn before that, and one that is late may not move what is read.
  const flick = async (step, pause) => {
    await page.mouse.move(500, 400);
    await chat.evaluate((element) => {
      let last = new Map();
      window.seen = { code: 0, apart: 0, far: 0, frames: 0 };
      const watch = () => {
        const view = element.getBoundingClientRect();
        const inView = (node) => { const { top, bottom } = node.getBoundingClientRect(); return bottom > view.top && top < view.bottom; };
        const now = new Map([...document.querySelectorAll(".zeros-md-prose p")].filter(inView).map((text) => [text, text.getBoundingClientRect().top]));
        const moves = [...now].filter(([text]) => last.has(text)).map(([text, top]) => top - last.get(text));
        window.seen.frames += 1;
        window.seen.code += [...document.querySelectorAll("[data-diagram]")].filter((block) => inView(block) && !block.querySelector("img")).length;
        if (Math.max(...moves) - Math.min(...moves) > 2) window.seen.apart += 1;
        window.seen.far = Math.max(window.seen.far, ...moves);
        last = now;
        window.watching = requestAnimationFrame(watch);
      };
      watch();
    });
    for (let turns = 0; turns < 200 && await chat.evaluate((element) => element.scrollTop) > step; turns++) {
      await page.mouse.wheel(0, -step);
      await page.waitForTimeout(pause);
    }
    await page.waitForTimeout(300);
    return page.evaluate(() => { cancelAnimationFrame(window.watching); return window.seen; });
  };
  const still = ({ apart, far, frames }, step) => frames > 20 && apart === 0 && far <= step + 2;
  await open("?many=24");
  // An unopened turn has room for its drawing once that is ready.
  await expect.poll(() => page.locator("[data-transcript-deferred]").evaluateAll((turns) => turns.length > 10 &&
    turns.slice(-15).every((turn) => turn.style.containIntrinsicSize)), patient).toBe(true);
  const fast = await flick(700, 60);
  check("a fast flick through 24 older diagrams meets only drawn ones, and no text moves by itself", fast.code === 0 && still(fast, 700), JSON.stringify(fast));
  let come;
  const waits = new Promise((resolve) => { come = resolve; });
  const wait = async (route) => { await waits; await route.continue(); };
  await page.route("**/diagram-frame.ts*", wait);
  await open("?many=24");
  setTimeout(come, 1_500);
  const late = await flick(240, 70);
  check("drawings that come in the middle of a flick move no text in view", late.code > 0 && still(late, 240) && await page.locator("[data-diagram] img").count() > 0, JSON.stringify(late));
  await page.unroute("**/diagram-frame.ts*", wait);

  // The oldest of 40 are not drawn yet when somebody goes to one of them.
  await open("?many=40");
  await expect(last.getByRole("img")).toBeVisible(patient);
  await page.getByRole("button", { name: "Jump to: Question 8", exact: true }).click({ force: true });
  await expect(blocks.filter({ hasText: "Login page 8]" }).getByRole("img")).toHaveCount(1);
  await page.waitForTimeout(1_000);
  const target = await page.locator("[data-turn-key]").filter({ hasText: "Question 8" }).evaluate((turn) =>
    turn.getBoundingClientRect().top - turn.closest(".zeros-agent-body").getBoundingClientRect().top);
  check("a turn picked from the list comes to the top of the view, with its diagram drawn", target >= 0 && target < 30, `${target}px`);

  // A slow first drawing, for a block that crosses the top of the view.
  let arrive;
  const held = new Promise((resolve) => { arrive = resolve; });
  await page.route("**/diagram-frame.ts*", async (route) => { await held; await route.continue(); });
  await open("?many=4");
  await chat.dispatchEvent("wheel", { deltaY: -100 });
  await expect.poll(() => blocks.count()).toBe(5);
  const crossing = blocks.nth(2);
  const below = () => page.getByText("After diagram 2").evaluate((text) => text.getBoundingClientRect().top);
  await crossing.evaluate((block) => { block.closest(".zeros-agent-body").scrollTop += block.getBoundingClientRect().top; });
  await page.waitForTimeout(300);
  const [was, room] = [await below(), await height(crossing)];
  arrive();
  await expect(crossing.getByRole("img")).toHaveCount(1);
  await page.waitForTimeout(200);
  check("a drawing that arrives at the top of the view leaves the text below it still", await height(crossing) > room + 100 &&
    Math.abs(await below() - was) < 1, `${await below() - was}px`);

  await page.goto(`${harnessBase}/harness-diagrams.html?cards&cloud`);
  const card = page.frameLocator('iframe[title="Diagrams"]');
  const drawings = card.locator(".diagram svg");
  await expect(drawings).toHaveCount(14, patient);
  const pie = card.locator(".pieCircle").first();
  const fill = () => pie.evaluate(node => getComputedStyle(node).fill);
  const centered = await card.locator(".mindmap-node:has(circle)").evaluate(node => {
    const center = selector => {
      const box = node.querySelector(selector).getBoundingClientRect();
      return box.left + box.width / 2;
    };
    return Math.abs(center("circle") - center("text")) < 1;
  });
  const spaced = await card.locator(".grid .tick text").evaluateAll(labels => {
    const boxes = labels.map(node => node.getBoundingClientRect());
    return boxes.length > 1 && boxes.every((box, i) => !i || box.left >= boxes[i - 1].right);
  });
  check("a card centres the mind map title and separates the dates of a plan", centered && spaced);
  const dark = await fill();
  await driver("theme", "light");
  await expect.poll(fill, patient).not.toBe(dark);
  await expect(drawings).toHaveCount(14, patient);
  const light = await fill();
  await driver("ownColors", { base: { hue: 250, intensity: 60 }, accent: "auto", contrast: 0.7 });
  await expect.poll(fill, patient).not.toBe(light);
  await expect(drawings).toHaveCount(14, patient);
  const flow = card.locator('.card:has(h2:text-is("Flowchart"))');
  const width = () => flow.locator("svg").first().evaluate(svg => svg.getBoundingClientRect().width);
  const fitted = await width();
  await flow.getByRole("button", { name: "Zoom in" }).click();
  const larger = await width();
  await flow.getByRole("button", { name: "Fit" }).click();
  check("a card redraws all diagrams on theme change and fits a zoomed drawing", larger > fitted && await width() === fitted);
  await flow.getByRole("button", { name: "Callback" }).click();
  await expect(flow.locator(".detail strong")).toHaveText("Callback");
  await flow.getByRole("button", { name: "Source" }).click();
  await expect(flow.locator("pre")).toBeVisible();
  await flow.getByRole("button", { name: "Source" }).click();
  check("a diagram in a card keeps its selection across Source", await flow.locator("pre").isHidden() &&
    await flow.locator('[aria-pressed="true"]').textContent() === "Callback");

  check("nothing in a diagram reaches the network", outside.length === 0, outside.join("\n"));
  check("diagrams raise no page error", errors.length === 0, errors.join("\n"));
}
