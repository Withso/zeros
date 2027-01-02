import { expect } from "@playwright/test";

const STORE = "/apps/desktop/src/renderer/features/agent/sessions-store.ts";
const CHATS = ["acp-personal", "acp-organization-local", "standard-cloud"];

/** What an agent asks is answered once, and only in the chat in front. The other chats stay open behind it with the same ask. */
export async function runChatAsksSmoke({ page, harnessBase, check }) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${harnessBase}/harness-acp-chat.html`);
  await expect(page.getByRole("button", { name: "Personal local" })).toBeVisible();

  const ask = (kind) => page.evaluate(async ({ store, chats, kind }) => {
    const { useSessionsStore } = await import(store);
    globalThis.acpChatFixture.decisions.length = 0;
    const permission = (id, number) => ({ permissionId: `${id}-${number}`, request: {
      sessionId: id, executionId: id, nativeRequestId: `${id}-${number}`,
      toolCall: { toolCallId: `${id}-${number}`, title: kind === "plan" ? "ExitPlanMode" : `Run check ${number}`, kind: kind === "plan" ? "switch_mode" : "execute",
        status: "pending", rawInput: kind === "plan" ? { plan: "# Plan" } : { command: `pnpm test ${number}` } },
      options: [{ optionId: "yes", name: "Allow once", kind: "allow_once" }, { optionId: "no", name: "Deny", kind: "reject_once" }],
    } });
    for (const id of chats) {
      const waiting = kind === "question" ? [] : kind === "plan" ? [permission(id, 1)] : [permission(id, 1), permission(id, 2)];
      useSessionsStore.getState().patchSession(id, {
        pendingPermission: waiting[0] ?? null, pendingPermissions: waiting,
        pendingQuestions: kind !== "question" ? [] : [{ questionId: `${id}-q`, request: {
          sessionId: id, executionId: id, questionId: `${id}-q`, nativeRequestId: `${id}-q`, source: "native_dialog", blocking: true,
          questions: [{ id: "which", prompt: "Which one should I take?", multiSelect: false, allowOther: true, options: [{ id: "1", label: "The first" }, { id: "2", label: "The second" }] }],
        } }],
      });
    }
  }, { store: STORE, chats: CHATS, kind });
  const answered = () => page.evaluate(() => globalThis.acpChatFixture.decisions.map(({ id, response }) => `${id} ${response.outcome.optionId ?? response.outcome.outcome}`));
  // The keys wait a moment after a card comes, for somebody who was writing. Nothing on the page tells that it is over.
  const settle = () => page.waitForTimeout(400);
  const cards = (selector) => page.locator(selector);

  await ask("permission");
  await expect(cards("[data-permission-card]")).toHaveCount(3);
  await settle();
  await page.evaluate(() => document.activeElement?.blur());
  for (let n = 0; n < 3; n++) await page.keyboard.press("Enter");
  expect(await answered()).toEqual(["acp-personal yes"]);
  await expect(cards("[data-permission-card]")).toHaveCount(3);
  check("Enter pressed three times allows the permission in front once; the next one and the other chats still wait", true);

  await settle();
  await page.keyboard.press("Backspace");
  expect(await answered()).toEqual(["acp-personal yes", "acp-personal no"]);
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Enter");
  expect(await answered()).toEqual(["acp-personal yes", "acp-personal no"]);
  await expect(cards("[data-permission-card]")).toHaveCount(2);
  check("With nothing left to answer in front, the keys answer nothing in a chat behind it", true);

  await page.getByRole("button", { name: "Organization local" }).click();
  await settle();
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press("Enter");
  expect(await answered()).toEqual(["acp-personal yes", "acp-personal no", "acp-organization-local yes"]);
  check("A chat brought to the front takes the keys for its own permission", true);

  await ask("question");
  const questions = page.getByText("Which one should I take?", { exact: true });
  await expect(questions).toHaveCount(3);
  await settle();
  await page.evaluate(() => document.activeElement?.blur());
  for (const key of ["2", "Enter", "Enter", "1", "Enter"]) await page.keyboard.press(key);
  expect(await answered()).toEqual(["acp-organization-local answered"]);
  await expect(questions).toHaveCount(2);
  check("A question is answered once, in the chat in front", true);

  await ask("plan");
  const approve = page.getByRole("button", { name: "Approve", exact: true });
  await expect(approve).toHaveCount(1);
  await approve.dblclick();
  expect(await answered()).toEqual(["acp-organization-local yes"]);
  await expect(approve).toHaveCount(0);
  check("A double click on Approve approves the plan in front once", true);

  await page.getByRole("button", { name: "Organization cloud" }).click();
  await ask("permission");
  await settle();
  await page.evaluate(() => document.activeElement?.blur());
  for (let n = 0; n < 2; n++) await page.keyboard.press("Enter");
  expect(await answered()).toEqual(["standard-cloud yes"]);
  check("A cloud chat answers its own permission once", true);
  expect(errors).toEqual([]);
}
