/* global document, getComputedStyle */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "@playwright/test";

/** An agent in Cloud hands work to one of the person's computers: they are asked in its chat, with "No" first. */
export async function runCloudHandoutsSmoke({ page, harnessBase, check }) {
  const base = `${new URL(harnessBase).origin}/apps/desktop/src/renderer/harnesses/harness-cloud-handouts.html`, shots = process.env.ZEROS_SMOKE_SHOTS;
  if (shots) await mkdir(shots, { recursive: true });
  const card = page.locator("[data-permission-card]"), box = page.locator("[contenteditable=true]"), state = page.locator("[data-chat-state]");
  const no = card.getByRole("button", { name: /^No/ }), yes = card.getByRole("button", { name: /^Approve once/ });
  const drive = (name, ...args) => page.evaluate(([to, values]) => globalThis.cloudHandouts[to](...values), [name, args]);
  const told = name => page.evaluate(key => globalThis.cloudHandouts[key], name);
  const shoot = async name => { if (shots) await page.screenshot({ path: join(shots, `cloud-handouts-${name}.png`) }); };
  const color = (locator, property) => locator.evaluate((node, key) => getComputedStyle(node)[key], property);
  const token = name => page.evaluate(variable => {
    const probe = document.createElement("div");
    probe.style.color = `var(${variable})`; document.body.append(probe);
    const value = getComputedStyle(probe).color; probe.remove(); return value;
  }, name);
  // The card takes no key and no click for a moment after it comes, so that one meant for something else can't answer it.
  const armed = () => page.waitForTimeout(600);

  for (const theme of ["dark", "light"]) {
    await page.goto(`${base}?theme=${theme}`);
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
    await expect(state).toHaveText("running");
    await box.click();
    await page.keyboard.type("Then compare them");
    const draft = await box.innerText();
    await drive("ask", [{ id: "first" }]);
    await expect(card).toContainText("Let this agent hand work to tower?");
    await expect(card.locator("[data-permission-context-item]")).toHaveText(["Codex · Default model", "New workspace in website", "Uses the sign-in on tower"]);
    await expect(card).toContainText("Run the benchmarks and send me the numbers.");
    await expect(no).toBeFocused();
    await expect(state).toHaveText("approval");
    expect(await color(card.getByText("Let this agent hand work to tower?"), "color")).toBe(await token("--fg1"));
    await shoot(`card-${theme}`);
    check(`The question comes in the chat that waits for it, with No first and the draft kept in ${theme}`, draft.includes("Then compare them") && await box.innerText() === draft && (await told("alerts")).join() === "approval:first");

    await armed();
    await yes.click();
    await expect(card).toHaveCount(0);
    await drive("ask", []);
    await expect(state).toHaveText("running");
    await expect(box).toBeFocused();
    check(`One click allows it once, and the message box has the keyboard again in ${theme}`, (await told("calls")).join() === "first:true");

    await drive("ask", [{ id: "project", always: "Acme web" }]);
    const always = card.getByRole("button", { name: "Always allow in Acme web" });
    await expect(always).toBeVisible();
    await expect(no).toBeFocused();
    await shoot(`always-${theme}`);
    await armed();
    await always.click();
    await expect(card).toHaveCount(0);
    await drive("ask", []);
    check(`They can allow the project for good, with No still first in ${theme}`, (await told("calls")).join() === "first:true,project:always");

    // Two at once: the press for the first is still on its way.
    await drive("ask", [{ id: "one" }, { id: "two", text: "Delete the old results." }]);
    await drive("answer", null);
    await expect(card).toContainText("Run the benchmarks");
    await armed();
    await page.keyboard.press("Shift+Tab");
    await expect(yes).toBeFocused();
    await page.keyboard.down("Enter");
    await expect(card).toHaveCount(0);
    await page.evaluate(() => { globalThis.cloudHandouts.settle("taken"); globalThis.cloudHandouts.answer("taken"); globalThis.cloudHandouts.ask([{ id: "two", text: "Delete the old results." }]); });
    await expect(card).toContainText("Delete the old results.");
    await page.keyboard.down("Enter"); await page.keyboard.down("Enter"); await page.keyboard.up("Enter");
    await expect(no).toBeFocused();
    expect((await told("calls")).slice(2)).toEqual(["one:true"]);
    await armed();
    await page.keyboard.press("Enter");
    await expect(card).toHaveCount(0);
    check(`The second question waits for the first, and a held Enter doesn't answer it in ${theme}`, (await told("calls")).slice(2).join() === "one:true,two:false");

    for (const [refused, words] of [
      ["document", "The question on tower was a different one. Read it again, then answer."],
      ["time", "The clock on tower or on this device is wrong. Correct it, then answer again."],
      ["signature", "tower couldn't confirm it was you. Try again."],
    ]) {
      await drive("ask", [{ id: refused, refused }]);
      const toast = page.locator("[data-sonner-toast]").filter({ hasText: words });
      await expect(toast).toContainText("Your answer didn't count");
      await expect(no).toBeFocused();
      if (refused === "time") await shoot(`refused-${theme}`);
      await armed();
      await yes.click();
      await expect(card).toHaveCount(0);
      expect((await told("calls")).at(-1)).toBe(`${refused}:true`);
    }
    check(`Each reason why an answer didn't count is said, and they can answer again in ${theme}`, true);

    await drive("ask", [{ id: "app", refused: "app" }]);
    const only = "This device can't allow work on tower. Answer on another one.";
    await expect(yes).toHaveAttribute("aria-disabled", "true");
    await expect(no).toHaveAttribute("aria-disabled", "true");
    await yes.hover();
    await expect(page.getByRole("tooltip")).toHaveText(only);
    await shoot(`app-${theme}`);
    await yes.click({ force: true });
    expect((await told("calls")).at(-1)).toBe("signature:true");
    await box.click();
    await page.keyboard.type("!");
    await expect(box).toBeFocused();
    await drive("question", true);
    await expect(card).toHaveCount(0);
    await expect(page.getByText("Which suite?")).toBeVisible();
    await drive("ask", [{ id: "over-question" }]);
    await expect(card).toBeVisible();
    await expect(page.getByText("Which suite?")).toHaveCount(0);
    await drive("question", false);
    const plan = page.getByText("Plan ready", { exact: true });
    await drive("plan", true);
    await expect(card).toBeVisible();
    await expect(plan).toHaveCount(0);
    await drive("ask", []);
    await expect(plan).toBeVisible();
    await drive("plan", false);
    await drive("ask", [{ id: "over-plan" }]);
    check(`A card that this device can't answer says so and holds up nothing else in ${theme}`, true);

    await drive("answer", "paused");
    await armed();
    await no.click();
    await expect(page.locator("[data-sonner-toast]").filter({ hasText: "Zeros has paused connections between computers. Try again later." })).toBeVisible();
    await drive("ask", []);
    check(`A pause is said when they press in ${theme}`, true);

    const alerts = (await told("alerts")).length;
    await drive("ask", [], true);
    await expect(page.getByText("Asking to hand work to tower", { exact: true })).toBeVisible();
    await expect(page.getByText("Waiting for approval on a device connected to tower", { exact: true })).toBeVisible();
    await expect(state).toHaveText("approval");
    await expect(card).toHaveCount(0);
    await shoot(`elsewhere-${theme}`);
    check(`Without a pairing the call says where its question waits in ${theme}`, (await told("alerts")).length === alerts);

    await page.goto(`${base}?theme=${theme}`);
    await expect(state).toHaveText("running");
    await drive("over");
    const rows = page.locator("[data-local-note=done] > div");
    await expect(rows).toHaveText([/^Chat finishedCodexBenchmarks of the new buildon tower · completed$/, /^Chat finishedon another computer · failed$/, /^Chat finishedClaudeCompare the numbers .*in Cloud · completed$/]);
    await expect(rows.locator("[data-local-link-pill]")).toHaveCount(2);
    await expect(page.locator("[data-user-bubble]")).toHaveCount(1);
    await expect(page.getByText("Work you handed on is over")).toHaveCount(0);
    await shoot(`over-${theme}`);
    const size = page.viewportSize();
    await page.setViewportSize({ width: 420, height: 700 });
    await expect.poll(() => rows.evaluateAll(all => all.every(row => row.scrollWidth <= row.clientWidth && row.clientHeight < 32))).toBe(true);
    await expect.poll(() => rows.locator("[data-tool-preview]").evaluateAll(all => all.every(end => end.scrollWidth <= end.clientWidth))).toBe(true);
    await shoot(`over-narrow-${theme}`);
    await page.setViewportSize(size);
    check(`Work that is over is a row of its own and nobody's message in ${theme}`, true);

    const said = (await told("calls")).length, stop = card.getByRole("button", { name: /^Stop here/ });
    await box.click();
    await drive("goOn", "on");
    await expect(card).toContainText("Agents passed work on 50 times without you. Continue?");
    await expect(card.getByRole("button")).toHaveText([/^Continue/, /^Stop here/]);
    await expect(stop).toBeFocused();
    await expect(state).toHaveText("approval");
    await shoot(`go-on-${theme}`);
    await armed();
    await page.keyboard.press("Enter");
    await expect(card).toHaveCount(0);
    await drive("goOn", null);
    await drive("goOn", "again");
    await armed();
    await card.getByRole("button", { name: /^Continue/ }).click();
    await expect(card).toHaveCount(0);
    await drive("goOn", null);
    await expect(state).not.toHaveText("approval");
    await expect(box).toBeFocused();
    check(`A chat that has gone on often asks the person, with Stop here first in ${theme}`, (await told("calls")).slice(said).join() === "on:false,again:true");

    const [, chat] = await drive("links"), pills = page.locator("[data-local-link-href*='/computer/']");
    await expect(pills).toHaveText([/Faster start$/, /Benchmarks of the new build$/, /Unavailable$/]);
    await pills.nth(1).hover();
    await expect(page.getByRole("tooltip")).toHaveText("Benchmarks of the new build on tower");
    await shoot(`links-${theme}`);
    await pills.nth(1).click();
    await expect.poll(async () => (await told("opened")).at(-1)).toMatchObject({ kind: "remote", fromLink: true });
    check(`A link to a computer is the ordinary pill and opens by itself in ${theme}`, chat.includes("?session="));

    await page.goto(`${base}?theme=${theme}`);
    await expect(state).toHaveText("running");
    await drive("handed", null);
    await drive("links");
    // The row "Handed work to tower" comes first.
    const row = page.locator("[data-local-link-pill=chat]").first();
    const same = page.locator("[data-local-link-href*='/computer/'][data-local-link-pill=chat]"), workspace = page.locator("[data-local-link-href*='/computer/'][data-local-link-pill=workspace]").first();
    await expect(page.getByText("Handed work to tower", { exact: true })).toBeVisible();
    await expect(row).toHaveText(/Benchmarks of the new build$/);
    const height = await row.evaluate(node => node.getBoundingClientRect().height);
    await drive("handed", "permission");
    for (const pill of [row, same]) await expect(pill).toHaveText(/Benchmarks of the new buildNeeds approval$/);
    await expect(workspace).toHaveText(/Faster start$/);
    expect(await color(row.getByText("Needs approval"), "color")).toBe(await token("--orange-text"));
    expect(await row.evaluate(node => node.getBoundingClientRect().height)).toBe(height);
    await shoot(`waits-${theme}`);
    await drive("handed", "question");
    await expect(same).toHaveText(/Needs input$/);
    await drive("handed", null);
    for (const pill of [row, same]) await expect(pill).toHaveText(/Benchmarks of the new build$/);
    check(`The link says what its chat on a computer waits for, and stops when it doesn't in ${theme}`, true);

    await page.goto(`${base}?theme=${theme}`);
    await expect(state).toHaveText("running");
    await drive("over", true);
    await expect(rows).toHaveText([/^Chat finishedCodexBenchmarks of the new buildon tower · completed$/, /^Chat finishedLinton another computer · failed$/, /^Chat finishedClaudeCompare the numbers .*in Cloud · completed$/]);
    await expect(page.locator("[data-user-bubble]")).toHaveCount(1);
    await shoot(`over-local-${theme}`);
    check(`A chat on this Mac shows the same row in ${theme}`, true);
  }
}
