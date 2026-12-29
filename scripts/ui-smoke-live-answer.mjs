import { expect } from "@playwright/test";

const ANSWER = `

Safari is strict about this. It drops a cookie that arrives after a redirect. Other browsers keep it.

Three places are involved:

1. \`src/auth/callback.ts\` now saves the session first.
2. \`src/auth/session.ts\` sets the cookie.
3. \`src/routes/login.tsx\` no longer sends people back.

It waits $2^{n}$ seconds, as [the guide][1] says.

I am now checking the three ways to sign in, one after the other.`;
const SENTENCE = "It drops a cookie that arrives after a redirect.";
/** What the agent writes meanwhile: lines, paragraphs, a table, code, and the address of the guide. */
const MORE = [...Array(24).fill(" The email link works and so does the company account."), "\n\nNext ", "\n\n| Way | Works |\n", "| --- | --- |\n",
  "| Email | yes |\n", "| `src/auth/google.ts` | yes |\n", "\n- one\n", "- two\n\n", "```ts\nconst a = 1;\n", "```\n\n", "Last words.\n\n", "[1]: https://example.test/guide\n\n", "Done"];

/** The finished part of an answer stays still while the rest is written. */
export async function runLiveAnswerSmoke({ page, check, harnessBase }) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const chat = page.locator("[data-chat='stream-A']");
  const open = async (query, motion, answer = ANSWER) => {
    await page.emulateMedia({ reducedMotion: motion });
    await page.goto(`${harnessBase}/harness-stream-renders.html${query}`);
    // The fixture's sidebar and workbench leave the chat no width.
    await page.addStyleTag({ content: "main > section { min-width: 900px !important; }" });
    await page.waitForFunction(() => document.querySelector("[data-chat='stream-A'] .composer-pm"));
    // Enough above it that the chat has to scroll, and follows.
    await page.evaluate((text) => globalThis.streamRenderFixture.appendText(text), `\n\n${"Words above the answer.\n\n".repeat(8)}${answer}`);
    if (answer === ANSWER) await expect(chat.locator("math").first()).toBeVisible();
    // All shown, but for the paragraph that is still written.
    await expect.poll(() => chat.locator("[data-reveal-inert]").count()).toBeLessThanOrEqual(1);
  };
  const write = (pieces, every = 50) => page.evaluate(([pieces, every]) => {
    globalThis.written = 0;
    globalThis.writing = setInterval(() => {
      globalThis.streamRenderFixture.appendText(pieces[globalThis.written % pieces.length]);
      globalThis.written++;
    }, every);
  }, [pieces, every]);
  const stop = () => page.evaluate(() => clearInterval(globalThis.writing));
  const updates = (count) => page.waitForFunction((until) => globalThis.written >= until, count);
  const written = () => page.evaluate(() => globalThis.written);
  const selected = () => page.evaluate(() => getSelection().toString());
  /** Where some words are, asked in one step: the page moves. */
  const place = (selector, words) => page.evaluate(([selector, words]) => {
    const element = [...document.querySelectorAll(selector)].find((candidate) => candidate.textContent.includes(words));
    const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, { acceptNode: (node) => node.data.includes(words) ? 1 : 3 }).nextNode();
    const range = document.createRange();
    range.setStart(text, text.data.indexOf(words));
    range.setEnd(text, text.data.indexOf(words) + words.length);
    const { left, right, top, height } = range.getBoundingClientRect();
    return { left, right, x: (left + right) / 2, y: top + height / 2 };
  }, [selector, words]);
  /** The button goes down on the first letter. The chat can scroll just before that, and stands still from then on. */
  const pressAtStart = async (selector, words) => {
    for (let press = 0; press < 10; press++) {
      const at = await place(selector, words);
      await page.mouse.move(at.left + 0.5, at.y);
      await page.mouse.down();
      if (Math.abs((await place(selector, words)).y - at.y) < 1) return;
      await page.mouse.up();
    }
  };
  const follows = () => chat.locator("[data-follows-tail]").evaluate((element) =>
    element.dataset.followsTail === "true" && element.scrollHeight - element.clientHeight - element.scrollTop < 4);

  // Find marks words that stay, while the rest is written.
  const findKeepsItsMarks = async () => {
    await chat.locator(".composer-pm").click();
    await page.keyboard.press("Meta+f");
    await page.getByRole("search", { name: "Find in chat" }).getByRole("textbox").fill("cookie");
    const marked = () => page.evaluate(() => ["zeros-find-match", "zeros-find-current"].flatMap((name) => [...globalThis.CSS.highlights.get(name) ?? []])
      .filter((range) => range.startContainer.isConnected).map((range) => range.startContainer.data.slice(range.startOffset, range.endOffset)));
    await expect.poll(marked).toEqual(["cookie", "cookie"]);
    await write([" more words", " are written"]);
    let kept = true;
    for (let look = 0; look < 10; look++) {
      await updates(look * 2);
      kept &&= (await marked()).join() === "cookie,cookie";
    }
    await stop();
    check("Find keeps both words marked at every look while the answer grows", kept);
  };

  /** Two links in turn, while the answer grows: each press has to bring its own file to the front. */
  const clicksOpenFiles = async (what) => {
    const links = [["src/auth/callback.ts", "Save first, redirect second."], ["src/auth/session.ts", "The cookie people stay signed in with."]];
    const workbench = page.locator("main > :last-child");
    await page.evaluate(() => document.addEventListener("pointerdown", (event) => {
      globalThis.pressed = event.target.closest?.("[data-file-path]")?.dataset.filePath;
    }, true));
    let [hit, opened] = [0, 0];
    for (let press = 0; press < 20 && hit < 8; press++) {
      const [path, words] = links[hit % 2];
      const link = await place("[data-chat='stream-A'] [data-file-path]", path);
      await page.mouse.move(link.x, link.y);
      await page.mouse.down();
      await page.waitForTimeout(90);
      await page.mouse.up();
      // The chat scrolls between two presses, so one can come down beside the link.
      if (await page.evaluate(() => globalThis.pressed) !== path) continue;
      hit++;
      opened += await workbench.getByText(words).waitFor({ timeout: 2_000 }).then(() => 1, () => 0);
    }
    check(what, hit === 8 && opened === 8, `${opened} of ${hit}`);
  };

  // The paragraph, and then the code, that the agent is writing right now, with the fade-in on.
  const growingPartIsInReach = async (name, query) => {
    await open(query, "no-preference", "\n\nBefore.\n\nThe change in `src/auth/callback.ts` goes with `src/auth/session.ts`, and it drops a cookie that arrives late. This goes on");
    const growing = chat.locator(".zeros-agent-md p", { hasText: "The change in" });
    await write([" more words", " are written", " here"]);
    await page.waitForFunction(() => parseFloat(document.querySelector("[data-chat='stream-A'] .zeros-agent-md").style.maxHeight) > 90);
    await clicksOpenFiles(`${name}: a link in the paragraph that is being written opens its file 8 times out of 8`);

    const words = "it drops a cookie that arrives late";
    await pressAtStart("[data-chat='stream-A'] .zeros-agent-md p", words);
    const at = await place("[data-chat='stream-A'] .zeros-agent-md p", words);
    const middle = await place("[data-chat='stream-A'] .zeros-agent-md p", "it drops a cookie");
    await page.mouse.move(middle.right, at.y, { steps: 5 });
    await page.waitForTimeout(1_300);
    const half = await selected();
    await page.mouse.move(at.right, at.y, { steps: 5 });
    await page.mouse.up();
    const whole = await selected();
    const released = await written();
    await updates(released + 10);
    check(`${name}: words in it stay selected through a slow drag and ten updates`,
      half === "it drops a cookie" && whole === words && await selected() === words, JSON.stringify([half, whole, await selected()]));
    await expect(page.locator("[data-chat-selection-popup='actions']")).toBeVisible();
    // Nothing a person cannot see yet can be reached, all they can see can.
    const reach = await growing.evaluate((paragraph) => {
      const answer = paragraph.closest(".zeros-agent-md");
      const end = answer.getBoundingClientRect().top + parseFloat(answer.style.maxHeight);
      return { shown: !paragraph.closest("[inert]"), hidden: paragraph.getBoundingClientRect().bottom > end };
    });
    check(`${name}: the lines it shows are in reach while more of it waits`, reach.shown && reach.hidden, JSON.stringify(reach));
    await stop();

    await page.evaluate((text) => globalThis.streamRenderFixture.appendText(text), `\n\n\`\`\`ts\n${"const first = 1;\n".repeat(8)}`);
    const copy = chat.locator(".zeros-md-codeblock").getByRole("button", { name: "Copy code" });
    await write(["const next = 2;\n"]);
    await expect(copy).toBeAttached();
    await page.evaluate(() => navigator.clipboard.writeText(""));
    await expect.poll(() => copy.evaluate((button) => !button.closest("[inert]"))).toBe(true);
    await copy.evaluate((button) => document.addEventListener("pointerdown", ({ target }) => { globalThis.pressed = button.contains(target); }, true));
    // Its place moves as the code grows, so a press can come down beside it.
    for (let press = 0, hit = false; press < 10 && !hit; press++) {
      const button = await copy.boundingBox();
      await page.mouse.move(button.x + button.width / 2, button.y + button.height / 2);
      await page.mouse.down();
      await page.waitForTimeout(90);
      await page.mouse.up();
      hit = await page.evaluate(() => globalThis.pressed);
    }
    const copied = await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()), { timeout: 2_000 }).toContain("const next = 2;").then(() => true, () => false);
    check(`${name}: the copy button of code that is being written copies it`, copied && await page.evaluate(() => globalThis.pressed));
    await stop();

    // The answer ends while a link is pressed. What folds up above it waits for the release.
    await growing.scrollIntoViewIfNeeded();
    const link = await place("[data-chat='stream-A'] [data-file-path]", "src/auth/callback.ts");
    await page.mouse.move(link.x, link.y);
    await page.mouse.down();
    await page.evaluate(() => globalThis.streamRenderFixture.finish());
    await page.waitForTimeout(90);
    const moved = (await place("[data-chat='stream-A'] [data-file-path]", "src/auth/callback.ts")).y - link.y;
    await page.mouse.up();
    const opened = await page.locator("main > :last-child").getByText("Save first, redirect second.").waitFor({ timeout: 2_000 }).then(() => true, () => false);
    check(`${name}: a link pressed while the answer ends opens its file`, opened && Math.abs(moved) < 1, JSON.stringify({ opened, moved }));
  };

  for (const [name, query, motion] of [
    ["Local", "?files=1", "no-preference"], ["Local, reduced motion", "?files=1", "reduce"],
    // Cloud and other computers hand the chat each new text whole.
    ["Whole updates", "?files=1&baseline=1", "no-preference"],
  ]) {
    await open(query, motion);
    await write([" more words", " are written", " here"]);
    await clicksOpenFiles(`${name}: a link held for 90 ms opens its file 8 times out of 8`);
    await stop();
    await expect.poll(follows).toBe(true);
    check(`${name}: the chat still follows the answer after the clicks`, await follows());
    if (motion === "reduce") {
      await findKeepsItsMarks();
      continue;
    }

    // A drag longer than the hold, in a finished paragraph, while the answer grows.
    const paragraph = await chat.locator(".zeros-agent-md p", { hasText: SENTENCE }).elementHandle();
    const top = () => paragraph.evaluate((element) => element.isConnected ? element.getBoundingClientRect().top : NaN);
    await write(MORE);
    await pressAtStart("[data-chat='stream-A'] .zeros-agent-md p", SENTENCE);
    const sentence = await place("[data-chat='stream-A'] .zeros-agent-md p", SENTENCE);
    const middle = await place("[data-chat='stream-A'] .zeros-agent-md p", "It drops a cookie that");
    await page.mouse.move(middle.right, sentence.y, { steps: 5 });
    const half = await selected();
    const [began, stood] = [await written(), await top()];
    await page.waitForTimeout(1_300);
    check(`${name}: a drag keeps its selection when the hold ends and the answer goes on`,
      half === "It drops a cookie that" && (await selected()) === half && (await written()) - began >= 15, JSON.stringify([half, await selected()]));
    const words = await chat.locator(".zeros-agent-md").textContent();
    check(`${name}: new words are on the page by then, and the chat stands still under the pointer`,
      words.includes("company account") && Math.abs((await top()) - stood) < 1, JSON.stringify([stood, await top()]));
    await page.mouse.move(sentence.right, sentence.y, { steps: 5 });
    check(`${name}: the drag goes on to the end of the sentence`, (await selected()) === SENTENCE, await selected());
    await page.mouse.up();
    const released = await written();
    await updates(released + 10);
    check(`${name}: ten updates later it is still selected`, (await selected()) === SENTENCE, await selected());
    await updates(MORE.length);
    await stop();
    check(`${name}: a table, a list, code and a link explained at the end leave it selected`,
      (await selected()) === SENTENCE && await chat.locator(".zeros-md-table").count() === 1 &&
        await chat.locator("a[href='https://example.test/guide']").count() === 1, await selected());
    await page.evaluate(() => globalThis.streamRenderFixture.finish());
    await page.waitForTimeout(300);
    check(`${name}: and so does the end of the answer`,
      (await selected()) === SENTENCE && await paragraph.evaluate((element) => element.isConnected), await selected());

    const popup = page.locator("[data-chat-selection-popup='actions']");
    await paragraph.scrollIntoViewIfNeeded();
    await expect(popup).toBeVisible();
    await page.keyboard.press("ControlOrMeta+c");
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    check(`${name}: copy takes the selected sentence`, copied === SENTENCE, copied);
    await expect(popup.getByRole("button", { name: "Reply", exact: true })).toBeVisible();
    const pills = chat.locator("[data-attachment-pill]", { hasText: SENTENCE.slice(0, 20) });
    const before = await pills.count();
    await popup.getByRole("button", { name: /Add to chat/ }).click();
    await expect(pills).toHaveCount(before + 1);

    // Two copies of a page differ in generated ids, and in the empty style the fade-in leaves.
    const same = await page.evaluate(async () => {
      const markup = (id) => {
        const copy = document.querySelector(`[data-chat='stream-${id}'] .zeros-agent-md`).cloneNode(true);
        for (const node of copy.querySelectorAll("[id], [aria-describedby], [aria-controls]")) for (const name of ["id", "aria-describedby", "aria-controls"]) node.removeAttribute(name);
        if (!copy.getAttribute("style")) copy.removeAttribute("style");
        return copy;
      };
      const written = markup("A");
      globalThis.streamRenderFixture.select("stream-B");
      await new Promise((resolve) => setTimeout(resolve, 300));
      const opened = markup("B");
      if (written.isEqualNode(opened)) return "same";
      const [left, right] = [written.innerHTML, opened.innerHTML];
      const from = [...left].findIndex((letter, index) => letter !== right[index]);
      return JSON.stringify([left, right].map((html) => html.slice(Math.max(0, from - 80), from + 160)));
    });
    check(`${name}: the finished answer is the page it is when opened finished`, same === "same", same);
  }

  await growingPartIsInReach("Local", "?files=1");
  await growingPartIsInReach("Whole updates", "?files=1&baseline=1");
  expect(errors).toEqual([]);
}
