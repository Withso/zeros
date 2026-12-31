/* global CSS, document, window */
import { expect } from "@playwright/test";

/** What find lights up, and where the chat stands. */
function painted(page) {
  return page.evaluate(() => {
    const words = (name) => [...(CSS.highlights.get(name) ?? [])].map((mark) => {
      const range = document.createRange();
      range.setStart(mark.startContainer, mark.startOffset);
      range.setEnd(mark.endContainer, mark.endOffset);
      const { top, bottom, left } = range.getClientRects()[0] ?? { top: -1, bottom: -1, left: -1 };
      const owner = mark.startContainer.parentElement, root = owner?.getRootNode();
      const hit = root?.elementFromPoint?.(left + 2, (top + bottom) / 2);
      return { text: range.toString(), around: mark.startContainer.data, top, bottom, onScreen: !!hit && (hit.contains(owner) || owner.contains(hit)) };
    });
    const chat = document.querySelector("[data-chat-pane]:not([inert]) .zeros-agent-body");
    const view = chat.getBoundingClientRect();
    return { others: words("zeros-find-match"), current: words("zeros-find-current")[0] ?? null, scrollTop: chat.scrollTop,
      atEnd: chat.scrollHeight - chat.scrollTop - chat.clientHeight <= 2, view: { top: view.top, bottom: view.bottom } };
  });
}

export async function runChatFindSmoke({ page, check, harnessBase }) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const bar = page.getByRole("search", { name: "Find in chat" });
  const field = bar.getByRole("textbox");
  const count = bar.locator("[data-find-count]");
  const composer = page.locator("[data-chat-pane]:not([inert]) .composer-pm");
  const driver = (name, ...args) => page.evaluate(([name, args]) => window.chatFind[name](...args), [name, args]);
  const open = async (query = "") => {
    await page.goto(`${harnessBase}/harness-chat-find.html${query}`, { waitUntil: "networkidle" });
    await expect(page.locator("[data-chat-pane]:not([inert]) [data-turn-key]").last()).toBeVisible();
    await expect.poll(async () => (await painted(page)).atEnd).toBe(true);
  };
  /** ⌘F takes the field again with its text selected, so typing replaces it. */
  const find = async (words) => {
    await page.keyboard.press("Meta+f");
    await expect(field).toBeFocused();
    await page.keyboard.type(words);
  };
  const lights = async (around, within) => {
    await expect.poll(async () => (await painted(page)).current?.around ?? "").toContain(around);
    // The chat may still settle on it.
    await expect.poll(async () => { const { current, view } = await painted(page); return !!current && current.onScreen && current.top >= view.top && current.bottom <= view.bottom; }).toBe(true);
    if (within) await expect(count).toHaveText(within);
  };

  for (const query of ["?theme=dark", "?theme=light&cloud"]) {
    const name = query.includes("cloud") ? "Cloud" : "Local";
    await open(query);
    check(`${name}: the page has the theme it is named after`, query.includes(await page.evaluate(() => `theme=${document.documentElement.dataset.theme}`)));
    const answer = page.getByText(/Some companies block every cookie/);
    await answer.dblclick();
    await expect(page.locator('[data-chat-selection-popup="actions"]')).toBeVisible();
    await page.keyboard.type("Also explain this in the sign-in guide.");
    await expect(composer).toHaveText("Also explain this in the sign-in guide.");
    await expect(page.locator("[data-chat-selection-popup]")).toHaveCount(0);
    // Clear it as a person does. fill("") deletes a selection that the editor
    // may take back in between, and then the words stay.
    await composer.press("ControlOrMeta+a");
    await composer.press("Backspace");
    await expect(composer).toHaveText("");
    await page.getByLabel("File", { exact: true }).click();
    await page.keyboard.press("Meta+l");
    await expect(composer).toBeFocused();
    check(`${name}: typing replaces an answer selection from the first letter and ⌘L returns from a file`, true);
    await composer.click();
    const before = await painted(page);
    await find("cookie");
    await expect(count).toHaveText("6 of 6");
    const first = await painted(page);
    check(`${name}: find starts at the newest match in view and leaves the chat where it was`,
      first.current?.around.includes("block every cookie") && first.scrollTop === before.scrollTop && first.others.length > 0, JSON.stringify(first));
    const box = await bar.boundingBox(), column = await composer.boundingBox();
    check(`${name}: the bar is 380 by 36 at the top right of the chat`, box.width === 380 && box.height === 36 && box.x + box.width > column.x + column.width, JSON.stringify({ box, column }));

    await page.keyboard.press("Shift+Enter");
    await lights("cookie", "5 of 6");
    await page.keyboard.press("Shift+Meta+g");
    await lights("Session cookie", "4 of 6");
    await page.keyboard.press("Shift+Enter");
    await lights("dropped the session cookie", "3 of 6");
    check(`${name}: a match in a folded step is not opened before its turn`, await page.getByText("set-cookie", { exact: true }).count() === 0);
    await page.keyboard.press("Shift+Enter");
    await lights("The cookie comes first", "2 of 6");
    await page.keyboard.press("Meta+g");
    await lights("dropped the session cookie", "3 of 6");
    check(`${name}: stepping opens the folded steps and lights up a changed line`, true);
    check(`${name}: ⇧⌘G steps back while the bar is open and stays from Git`, (await page.evaluate(() => window.chatFind.log.gitShortcuts)) === 0);

    for (const [words, around] of [["zanzibar", "zanzibar suite"], ["quokka", "the word quokka"], ["wombat", "wombat: 30 days"], ["narwhal", "The narwhal report"], ["remembered", "Remembered device"], ["pangolin about callback.ts", "Tell the pangolin"]]) {
      await find(words);
      await lights(around, "1 of 1");
    }
    check(`${name}: it reaches command output, a long folded message, a sub-agent's steps, its report, a table and a draft sent along with an action`, true);

    const { scrollTop } = await painted(page);
    await find("xyzzy");
    await expect(count).toHaveText("No matches");
    check(`${name}: no match says so and never moves the chat`, (await painted(page)).scrollTop === scrollTop);
    await page.keyboard.press("Escape");
    await expect(bar).toHaveCount(0);
    const closed = await painted(page);
    check(`${name}: Escape closes, clears the marks and gives the cursor back`,
      closed.current === null && closed.others.length === 0 && await composer.evaluate((element) => element.contains(document.activeElement)));
    // The cursor stays in the bar, so Enter never sends the message that waits below.
    await page.keyboard.type("Not sent yet");
    await find("cookie");
    await expect(count).toHaveText(/of 6$/);
    const { around } = (await painted(page)).current;
    await bar.getByRole("button", { name: "Previous match" }).click();
    await expect(field).toBeFocused();
    await page.keyboard.press("Enter");
    await lights(around);
    await page.keyboard.press("Escape");
    await expect(composer).toHaveText("Not sent yet");
    check(`${name}: an arrow keeps the cursor in the bar`, await composer.evaluate((element) => element.contains(document.activeElement)));
    await page.keyboard.press("Shift+Meta+g");
    check(`${name}: with the bar closed ⇧⌘G is Git's again`, (await page.evaluate(() => window.chatFind.log.gitShortcuts)) === 1);
  }

  // ⌘F belongs to what holds the cursor.
  for (const label of ["File", "Terminal"]) {
    await page.getByRole("textbox", { name: label }).focus();
    await page.keyboard.press("Meta+f");
    check(`⌘F in a ${label.toLowerCase()} is not the chat's`, await bar.count() === 0);
  }
  await composer.click();
  await page.keyboard.press("Control+f");
  check("⌃F stays a text key", await bar.count() === 0);
  await find("cookie");
  await page.getByRole("button", { name: "Other chat" }).click();
  check("another chat starts without the bar", await bar.count() === 0);

  // The agent writes while the bar is open.
  await open();
  await composer.click();
  await find("cookie");
  await expect(count).toHaveText("6 of 6");
  const still = await painted(page);
  await driver("prompt", "Tell me about the cookie");
  for (let line = 0; line < 6; line++) await driver("write", `${"A cookie is a small file that a site keeps. ".repeat(4)}\n\n`);
  await expect(count).toHaveText("6 of 31");
  const grown = await painted(page);
  check("while the agent writes the count goes up and the chat stays still",
    grown.current?.around === still.current?.around && Math.abs(grown.current.top - still.current.top) < 1, JSON.stringify([still.current, grown.current]));
  check("a screen reader is not told each time the count grows", await bar.getByRole("status").textContent() === "6 of 6");
  await driver("done");
  await page.keyboard.press("Escape");

  // The last match is at the very end, where a chat follows its agent.
  for (const immediate of [true, false]) {
    await open(immediate ? "?theme=dark" : "?theme=light&cloud");
    await composer.click();
    await find("another site");
    await page.keyboard.press("Escape");
    await find("sign-in");
    await page.keyboard.press("Enter");
    await lights("sign-in");
    await find("how to allow it");
    if (immediate) {
      // Catch the first frame with the hit, while search is still positioning it.
      await page.waitForFunction(() => document.querySelector("[data-find-count]")?.textContent === "1 of 1"
        && CSS.highlights.get("zeros-find-current")?.size === 1);
    } else {
      await lights("how to allow it", "1 of 1");
    }
    const last = await painted(page);
    await driver("prompt", "And now?");
    for (let line = 0; line < 6; line++) await driver("write", `${"The agent goes on writing. ".repeat(12)}\n\n`);
    await expect.poll(async () => (await painted(page)).atEnd).toBe(false);
    const next = await painted(page);
    await expect(count).toHaveText("1 of 1");
    check(`a match at the end stays put when the agent writes ${immediate ? "immediately" : "later"}`,
      [last, next].every(({ current, view }) => current?.text === "how to allow it" && current.onScreen && current.top >= view.top && current.bottom <= view.bottom)
      && Math.abs(next.current.top - last.current.top) < 1, JSON.stringify({ last, next }));
    await driver("done");
  }
  await field.fill("(".repeat(20_000));
  await expect(count).toHaveText("No matches");
  check("a long paste is cut", (await field.inputValue()).length === 1_000);
  await page.keyboard.press("Escape");

  // A thousand older messages that only the engine holds.
  await open("?older=1000");
  await composer.click();
  await find("marmalade");
  await lights("write the marmalade guide", "1 of 1");
  check("a word of the first message of a long chat is found", await driver("loaded") > 1_000);
  await page.keyboard.press("Escape");
  await open("?older=1000");
  await composer.click();
  await find("cookie");
  await expect(count).toHaveText("6 of 6+");
  check("a plus says that older messages may have more", true);
  await find("older question 249");
  await lights("Older question 249", "1 of 1+");
  await page.keyboard.press("Shift+Enter");
  await expect(count).toHaveText("1 of 1");
  check("the plus goes once the whole history was read", true);
  await find("kiwano");
  await lights("The kiwano is here", "1 of 1+");
  check("a match deep inside a long answer that was never drawn is on screen", true);
  await page.keyboard.press("Escape");
  await open("?older=1000");
  await composer.click();
  const loaded = await driver("loaded"), { scrollTop } = await painted(page);
  await find("xyzzy");
  await expect(count).toHaveText("No matches");
  check("a word that is nowhere loads nothing and never moves the chat", await driver("loaded") === loaded && (await painted(page)).scrollTop === scrollTop);
  await page.keyboard.press("Escape");

  // The loaded part starts inside a turn whose own message stands above the gap.
  await open("?older=1000&inside");
  await composer.click();
  await find("older");
  await lights("Older answer 249");
  check("messages in the gap come before the message above it", true);
  await page.keyboard.press("Escape");
  check("find in chat raises no page error", errors.length === 0, errors.join("\n"));
}
