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
  const open = async (query, motion) => {
    await page.emulateMedia({ reducedMotion: motion });
    await page.goto(`${harnessBase}/harness-stream-renders.html${query}`);
    // The fixture's sidebar and workbench leave the chat no width.
    await page.addStyleTag({ content: "main > section { min-width: 900px !important; }" });
    await page.waitForFunction(() => document.querySelector("[data-chat='stream-A'] .composer-pm"));
    // Enough above it that the chat has to scroll, and follows.
    await page.evaluate((text) => globalThis.streamRenderFixture.appendText(text), `\n\n${"Words above the answer.\n\n".repeat(8)}${ANSWER}`);
    await expect(chat.locator("math").first()).toBeVisible();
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

  for (const [name, query, motion] of [
    ["Local", "?files=1", "no-preference"], ["Local, reduced motion", "?files=1", "reduce"],
    // Cloud and other computers hand the chat each new text whole.
    ["Whole updates", "?files=1&baseline=1", "no-preference"],
  ]) {
    await open(query, motion);
    // Two links in turn: each press has to bring its own file to the front.
    const links = [["src/auth/callback.ts", "Save first, redirect second."], ["src/auth/session.ts", "The cookie people stay signed in with."]];
    const workbench = page.locator("main > :last-child");
    await page.evaluate(() => document.addEventListener("pointerdown", (event) => {
      globalThis.pressed = event.target.closest?.("[data-file-path]")?.dataset.filePath;
    }, true));
    await write([" more words", " are written", " here"]);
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
    check(`${name}: a link held for 90 ms opens its file 8 times out of 8`, hit === 8 && opened === 8, `${opened} of ${hit}`);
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
    const sentence = await place("[data-chat='stream-A'] .zeros-agent-md p", SENTENCE);
    const middle = await place("[data-chat='stream-A'] .zeros-agent-md p", "It drops a cookie that");
    await write(MORE);
    await page.mouse.move(sentence.left + 0.5, sentence.y);
    await page.mouse.down();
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

  expect(errors).toEqual([]);
}
