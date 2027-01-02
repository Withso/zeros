import { expect } from "@playwright/test";

const SRC = "/apps/desktop/src/renderer/features";

/** "New agent chat" in Settings, Internal changes an open chat: nothing of what somebody wrote or the agent writes is lost. */
export async function runChatSwitchSmoke({ page, harnessBase, check }) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.emulateMedia({ reducedMotion: "reduce" });
  const staff = () => page.evaluate(async (src) => {
    const { acceptOrganizationSnapshot } = await import(`${src}/team/team-store.ts`);
    acceptOrganizationSnapshot({ user: { id: "staff", email: "staff@example.test", displayName: null, staffRole: "developer" }, organizations: [], teams: [] });
  }, SRC);
  const turn = (on) => page.evaluate(async ([src, on]) => {
    const { setInternalFeatureEnabled } = await import(`${src}/settings/internal-features.ts`);
    setInternalFeatureEnabled("agentChat", on);
  }, [SRC, on]);
  // Marks what is drawn now. A side that took over has drawn it anew, so the mark is gone.
  const mark = (selector) => page.locator(selector).first().evaluate((element) => { element.dataset.drawnBefore = ""; });
  const swapped = (selector) => expect(page.locator(`${selector}[data-drawn-before]`)).toHaveCount(0);

  for (const where of ["local", "cloud"]) {
    await page.goto(`${harnessBase}/harness-stream-renders.html?place=${where}`);
    // The fixture's sidebar and workbench leave the chat no width.
    await page.addStyleTag({ content: "main > section { min-width: 900px !important; }" });
    const chat = page.locator("[data-chat='stream-A']"), field = chat.locator(".composer-pm");
    await field.click();
    await staff();
    await page.evaluate(async (src) => {
      const { useSessionsStore } = await import(`${src}/agent/sessions-store.ts`);
      const slot = useSessionsStore.getState().sessions["stream-A"];
      // Turns to scroll through, and a message that waits behind the running one.
      const earlier = Array.from({ length: 12 }, (_, n) => [
        { id: `u${n}`, kind: "text", role: "user", text: `Question ${n}`, createdAt: n * 2 - 100 },
        { id: `a${n}`, messageId: `a${n}`, kind: "text", role: "agent", text: "An answer of some length. ".repeat(40), createdAt: n * 2 - 99 },
      ]).flat();
      useSessionsStore.getState().patchSession("stream-A", { messages: [...earlier, ...slot.messages,
        { id: "waits", kind: "text", role: "user", text: "And then the tests", queued: true, createdAt: 9 }] });
    }, SRC);
    const waiting = chat.locator("[data-queued-messages]");
    await expect(waiting).toContainText("And then the tests");
    await page.keyboard.type("Half a thought");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("on two lines");
    const draft = await field.innerText();
    const write = (text) => page.evaluate((text) => globalThis.streamRenderFixture.appendText(text), text);
    const answer = chat.locator(".zeros-agent-messages");
    await write(" one");
    // Somebody who reads further up stays there.
    const scroller = chat.locator(".zeros-agent-body");
    // The height of turns out of view is an estimate, so the place is where the turn in view stands, not a number of pixels.
    const place = () => scroller.evaluate((element) => {
      const edge = element.getBoundingClientRect().top;
      const turn = [...element.querySelectorAll("[data-checkpoint-id]")].findLast((each) => each.getBoundingClientRect().top <= edge);
      return { turn: turn?.dataset.checkpointId, from: turn ? turn.getBoundingClientRect().top - edge : 0 };
    });
    await scroller.hover();
    await page.mouse.wheel(0, -600);
    await expect.poll(async () => (await place()).turn).not.toBe("u11");
    await page.waitForTimeout(300);
    const read = await place();
    expect(read.turn).toMatch(/^u\d+$/);

    let said = "The answer starts here. one";
    for (const on of [true, false]) {
      for (const part of ["[data-chat='stream-A'] .composer-pm", "[data-chat='stream-A'] .zeros-agent-body", "[data-chat='stream-A'] [data-queued-messages]"]) await mark(part);
      await turn(on);
      await swapped("[data-chat='stream-A'] .zeros-agent-body");
      await swapped("[data-chat='stream-A'] [data-queued-messages]");
      expect(await field.innerText()).toBe(draft);
      await expect(waiting).toContainText("And then the tests");
      await write(on ? " two" : " three");
      said += on ? " two" : " three";
      await expect(answer).toContainText(said);
      await expect.poll(async () => {
        const now = await place();
        return now.turn === read.turn && Math.abs(now.from - read.from) < 3;
      }, { message: "the place somebody reads" }).toBe(true);
    }
    await field.click();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.type(", and more");
    expect(await field.innerText()).toBe(`${draft}, and more`);
    check(`${where}: the switch keeps the draft, the answer that is being written, the waiting message and the place somebody reads, on and off`, true);
  }

  await page.goto(`${harnessBase}/harness-remote-chat-dock.html`);
  const box = page.getByRole("textbox", { name: "Message" }), card = page.locator("[data-queued-messages]");
  await expect(card).toContainText("2 queued messages");
  await staff();
  await box.click();
  await page.keyboard.type("Half a thought");
  for (const on of [true, false]) {
    await mark("[data-queued-messages]");
    await turn(on);
    await swapped("[data-queued-messages]");
    await expect(box).toHaveText("Half a thought");
    await expect(card).toContainText("2 queued messages");
  }
  check("Another computer's chat: the switch keeps the draft and the waiting messages, on and off", true);
  expect(errors).toEqual([]);
}
