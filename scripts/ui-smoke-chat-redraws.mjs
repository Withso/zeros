import { expect } from "@playwright/test";

/** Typing and streaming cost what they did: what each redraws is counted. */
export async function runChatRedrawsSmoke({ page, harnessBase }) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(`${harnessBase}/harness-stream-renders.html`);
  // The fixture's sidebar and workbench leave the chat no width.
  await page.addStyleTag({ content: "main > section { min-width: 900px !important; }" });
  const field = page.locator("[data-chat='stream-A'] .composer-pm");
  await field.click();
  await expect(field).toBeFocused();

  const redraws = async (work) => {
    await page.evaluate(() => { globalThis.streamRenderCounts = {}; });
    await work();
    await page.waitForTimeout(150);
    const counts = await page.evaluate(() => globalThis.streamRenderCounts);
    return { chat: counts.AgentChatBody ?? 0, box: counts.ChatBox ?? 0 };
  };
  // Send turns on with the first letter and off with the last.
  expect(await redraws(() => page.keyboard.press("a"))).toEqual({ chat: 1, box: 1 });
  expect(await redraws(() => page.keyboard.type("bcdefghijk"))).toEqual({ chat: 0, box: 0 });
  await expect(field).toHaveText("abcdefghijk");
  const stream = await page.evaluate(() => globalThis.streamRenderFixture.measure());
  // Every word is there: 10 frames of 30.
  await expect.poll(async () => (await page.locator("[data-chat='stream-A'] .zeros-agent-messages").textContent()).split(" x").length - 1).toBe(300);
  expect({ chat: stream.renders.AgentChatBody ?? 0, box: stream.renders.ChatBox ?? 0 }).toEqual({ chat: 0, box: 0 });
  await expect(field).toHaveText("abcdefghijk");
  expect(await redraws(async () => {
    for (let n = 0; n < 11; n++) await page.keyboard.press("Backspace");
  })).toEqual({ chat: 1, box: 1 });
  expect(errors).toEqual([]);
}
