import type { Locator, Page } from "@playwright/test";
import { expect, it } from "vitest";
import { assignedLaunch, createPersonalChat, ownMacSignIn, showMachines, soleWriter } from "./installed-own-mac";

function windowActions(options: { staff?: boolean; remote?: boolean; publishing?: boolean; crumb?: boolean; pages?: string[] } = {}) {
  const actions: string[] = [];
  const pages = options.pages ?? ["favorites", "opencode"];
  let index = 0;
  let remote = !!options.remote, publishing = options.publishing ?? true;
  const item = (name: string): Locator => ({
    ...selectors,
    async click() {
      if (name === "Internal" && options.staff === false) throw new Error("No staff controls");
      actions.push(name);
      if (name === "Remote workspaces") remote = !remote;
      if (name === "Create a private GitHub repo") publishing = !publishing;
    },
    async getAttribute(key: string) {
      if (key === "data-model-page") return pages[index];
      if (key === (options.crumb ? "data-session-crumb" : "data-chat-id") && (!options.crumb || name.includes("data-session-crumb"))) return "existing-chat";
      if (key === "aria-checked") return String(name === "Remote workspaces" ? remote : publishing);
      return null;
    },
    async press(key: string) {
      actions.push(key);
      if (key === "ArrowRight") index = (index + 1) % pages.length;
    },
    async fill(value: string) { actions.push(name + "=" + value); },
    getByPlaceholder: (name: string) => item(name),
    first: () => item(name),
    last: () => item(name),
    filter: () => item(name),
    async waitFor() {},
    async isVisible() { return false; },
    async innerText() { return "local-proof"; },
  } as unknown as Locator);
  const selectors = {
    locator: (name: string): ReturnType<typeof item> => item(name),
    getByRole: (role: string, input: { name?: string } = {}): ReturnType<typeof item> => item(input.name ?? (role === "switch" ? "Create a private GitHub repo" : role)),
  };
  return { actions, page: selectors as unknown as Page };
}

it("enables Remote workspaces through Internal once, then opens Machines without editing preferences", async () => {
  const { page, actions } = windowActions();
  await showMachines(page);
  expect(actions).toEqual(["Settings", "Internal", "Remote workspaces", "Machines"]);
  await showMachines(page);
  expect(actions.filter(name => name === "Remote workspaces")).toHaveLength(1);
});

it("stops when the test owner has no staff controls", async () => {
  const { page, actions } = windowActions({ staff: false });
  await expect(showMachines(page)).rejects.toThrow();
  expect(actions).toEqual(["Settings"]);
});

it.each([true, false])("creates a Local project and chat without publishing when GitHub starts at %s", async publishing => {
  const { page, actions } = windowActions({ publishing });
  expect(await createPersonalChat(page, "/scratch")).toBe("existing-chat");
  expect(actions).toEqual(["Create workspace", "Choose project", "Start from scratch",
    "Parent folder=/scratch", "Project name=local-proof", ...(publishing ? ["Create a private GitHub repo"] : []), "Create",
    "[data-model-pill-label]:visible", "ArrowRight", '[data-value="opencode:localtest/qwenlocal"]', "Create"]);
});

it("needs one matching writer even when Local opens the same database twice", () => {
  const one = "p123\nf8\nau\nf9\nau\np234\nf10\nar\n";
  expect(soleWriter(one, 123)).toBe(true);
  expect(soleWriter(one, 234)).toBe(false);
  expect(soleWriter(one + "p345\nf9\naw\n", 123)).toBe(false);
  expect(soleWriter(one + "p345\nf9\na \n", 123)).toBe(false);
  expect(soleWriter("", 123)).toBe(false);
});

it("passes the one-use Dev assignment only to the app launch and leaves the engine environment alone", () => {
  const base = { HOME: "/disposable" };
  const input = { ZEROS_DEV_SESSION_ASSIGNMENT: "/tests/assigned", unrelated: "ignored" };
  expect(assignedLaunch(base, input)).toEqual({ ...base, ZEROS_DEV_SESSION_ASSIGNMENT: "/tests/assigned" });
  expect(input).toEqual({ unrelated: "ignored" });
  expect(base).toEqual({ HOME: "/disposable" });
  expect(() => assignedLaunch(base, input)).toThrow();
  expect(() => assignedLaunch(base, { ZEROS_DEV_SESSION_ASSIGNMENT: "relative" })).toThrow();
});

it("uses the preview account when handed over and still accepts a one-use assignment", () => {
  const assigned = { ZEROS_DEV_SESSION_ASSIGNMENT: "/tests/assigned" };
  expect(ownMacSignIn({})).toBeNull();
  expect(ownMacSignIn(assigned)).toBe("assignment");
  expect(ownMacSignIn({ ZEROS_TEST_HANDOVER: "/tests/handover" })).toBe("account");
  expect(ownMacSignIn({ ...assigned, ZEROS_TEST_HANDOVER: "/tests/handover" })).toBe("account");
});

it("recognizes a single session in the workspace header without a split pane or a chat tab", async () => {
  const { page } = windowActions({ crumb: true });
  expect(await createPersonalChat(page, "/scratch")).toBe("existing-chat");
});

it("opens OpenCode in Create from a different default before waiting for its model", async () => {
  const { page, actions } = windowActions({ pages: ["favorites", "claude", "codex", "opencode"] });
  await createPersonalChat(page, "/scratch");
  expect(actions.slice(-5)).toEqual(["ArrowRight", "ArrowRight", "ArrowRight", '[data-value="opencode:localtest/qwenlocal"]', "Create"]);
});

it("stops after one circuit if OpenCode is not available in Create", async () => {
  const { page, actions } = windowActions({ pages: ["favorites", "claude"] });
  await expect(createPersonalChat(page, "/scratch")).rejects.toThrow("OpenCode is unavailable in Create");
  expect(actions.slice(-2)).toEqual(["ArrowRight", "ArrowRight"]);
});
