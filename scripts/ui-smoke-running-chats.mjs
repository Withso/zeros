/* global window */
import { expect } from "@playwright/test";

/** A chat that another chat's agent began, and that nobody has opened: it is as visible as one that is open. */
export async function runRunningChatsSmoke({ page, check, harnessBase }) {
  const open = async () => { await page.goto(`${harnessBase}/harness-running-chats.html`); await page.waitForFunction(() => !!window.runningChats); };
  const does = (name, ...args) => page.evaluate(([name, args]) => window.runningChats[name](...args), [name, args]);
  const says = expected => expect.poll(() => does("says"), { timeout: 5_000 }).toMatchObject(expected);
  const working = { panel: "running", sidebar: "working", next: 0 };

  for (const [ask, kind] of [["approval", "approval"], ["plan", "plan"], ["question", "input"]]) {
    await open();
    await does("known");
    await does("begin");
    await says(working);
    await does("ask", ask);
    await says({ panel: kind, sidebar: kind, next: 1, alerts: [kind === "input" ? "answer" : "approval"] });
    expect(await does("loads")).toEqual([{ type: "AGENT_LOAD_SESSION", chatId: "begun", adoptOnly: true }]);
    check(`a begun chat that nobody opened shows its ${ask}`, true);
  }

  // Nobody has seen its beginning, so none of it may count as loaded: opening it reads everything that is saved.
  await open();
  await does("known");
  await does("begin");
  await says(working);
  await does("writes", "I look at the files first.");
  await says(working);
  await expect.poll(() => does("keeps")).toEqual({ transcript: "cold", messages: 0 });
  check("what a begun chat writes is read when it's opened, with its beginning", true);

  // The window hears of the chat itself later than of its turn, and the card is there before the session answers.
  await open();
  await does("hold");
  await does("begin");
  expect(await does("loads")).toEqual([]);
  await does("known");
  await does("ask", "approval");
  await does("release");
  await says({ panel: "approval", sidebar: "approval", next: 1, alerts: ["approval"] });
  await does("answered");
  await says(working);
  await does("end", "completed");
  await says({ panel: "idle", sidebar: null, next: 0 });
  expect((await does("says")).alerts).toEqual(["approval"]);
  check("and once it's answered and over it says so", true);

  await open();
  await does("known");
  await does("begin");
  await says(working);
  await does("end", "failed");
  await says({ panel: "idle", sidebar: null, alerts: ["failed"] });
  check("one that failed is told as failed", true);

  // A turn that is over before the window has its session leaves nothing that looks like work.
  await open();
  await does("known");
  await does("hold");
  await does("begin");
  await does("end", "completed");
  await does("release");
  await page.waitForTimeout(300);
  await says({ panel: "idle", sidebar: null, next: 0, alerts: [] });

  await open();
  await does("known");
  await does("overMeanwhile");
  await does("begin");
  await expect.poll(() => does("loads")).toHaveLength(1);
  await page.waitForTimeout(300);
  await says({ panel: "idle", sidebar: null, next: 0 });
  check("a turn that was over at once leaves nothing behind", true);
}
