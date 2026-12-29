// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const BOT = "22222222-2222-4222-8222-222222222222";
const ORG = "33333333-3333-4333-8333-333333333333";
const client = vi.hoisted(() => ({
  getBot: vi.fn(),
  getBotMessages: vi.fn(),
  watchBot: vi.fn(() => () => {}),
  updateBotQueue: vi.fn(async () => {}),
  removeBotQueueItem: vi.fn(async () => {}),
  sendBotQueueItem: vi.fn(async () => {}),
  performBotAction: vi.fn(async () => {}),
  retryBotWake: vi.fn(async () => {}),
  getBotFile: vi.fn(),
  getBotResult: vi.fn(),
  sendBotMessage: vi.fn(),
  listBots: vi.fn(),
  getBotOptions: vi.fn(),
  updateBot: vi.fn(),
}));
vi.mock("../../../platform/cloud-bots", () => client);
const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }));
vi.mock("../../../shared/ui/primitives/elements", async (original) => ({
  ...await original<typeof import("../../../shared/ui/primitives/elements")>(), toast,
}));
const projects = vi.hoisted(() => ({ getCloudProjects: vi.fn(async () => ({ projects: [] as unknown[] })) }));
vi.mock("../../../platform/cloud-github-levels", () => projects);

import type { BotSummary } from "../../../platform/cloud-bots";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import * as settingsNavigation from "../../settings/settings-navigation";
import { ControlPlaneError } from "../../team/control-plane";
import { AVATAR_COLORS } from "../avatar";
import { BotView } from "../bot-view";
import { discardPendingSend } from "../bot-send";
import { botHistoryCache, botKey, botProfileCache, clearBotsScope, readWholeHistory } from "../bots-data";
import { setBotDraft } from "../bots-nav";

const scope = { userId: "user", organizationId: ORG };
const summary: BotSummary = {
  id: BOT, name: "Scout", avatar: { version: 1, type: "clover", color: AVATAR_COLORS[0], shading: "fabric" },
  revision: 4, updatedAt: "2026-12-18T10:00:00.000Z", lifecycle: "active", activity: "idle",
};
const heldElsewhere = { id: "44444444-4444-4444-8444-444444444444", text: "Also check refunds", revision: 9, editing: true };

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  for (const fn of [...Object.values(client), toast, toast.error]) fn.mockClear();
  client.performBotAction.mockImplementation(async () => {});
  client.retryBotWake.mockImplementation(async () => {});
  botHistoryCache.clear();
  botProfileCache.clear();
  clearBotsScope(scope);
  discardPendingSend(botKey(scope, BOT));
  setBotDraft(botKey(scope, BOT), "");
  projects.getCloudProjects.mockClear();
  client.getBot.mockResolvedValue({
    ...summary, organizationId: ORG, ownerUserId: "user", projectId: "p", instructions: null,
    agent: "claude", model: "claude-opus-5-5", effort: "high", fast: false, createdAt: summary.updatedAt,
  });
  client.getBotMessages.mockResolvedValue({ messages: [], nextAfter: null, queue: [heldElsewhere], lifecycle: "active", activity: "idle" });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });

describe("BotView", () => {
  it("never combines previously readable replies with a page fetched after Pro ended", async () => {
    const expired = { proRequired: true, messages: [{ id: "request", role: "user", text: "Question" }], nextAfter: null };
    client.getBotMessages.mockResolvedValueOnce({ messages: [{ id: "reply", text: "Source" }], nextAfter: 1 })
      .mockResolvedValueOnce({ ...expired, messages: [] }).mockResolvedValueOnce(expired);
    expect(await readWholeHistory(ORG, BOT)).toEqual(expired);
    expect(client.getBotMessages.mock.calls.map(call => call[2])).toEqual([0, 1, 0]);
  });

  it("opens a verified report without Pro but shows session and Git labels without actions", async () => {
    client.getBotMessages.mockResolvedValue({ proRequired: true, queue: [], nextAfter: null, lifecycle: "active", activity: "idle",
      messages: [{ text: "Answer", id: "reply", role: "bot", createdAt: summary.updatedAt, file: { id: FILE, name: "saved.md" },
        results: ["session", "git"].map(kind => ({ kind, id: kind, title: kind, repository: "example/web" })) }] });
    client.getBotFile.mockResolvedValue({ name: "saved.md", markdown: "Saved report" });
    await renderView();
    expect(host.textContent).toContain("Answer");
    for (const kind of ["session-ref", "git"]) {
      const label = host.querySelector(`[data-bot-${kind}]`);
      expect(label).not.toBeNull();
      expect(label!.querySelector("button")).toBeNull();
    }
    expect(host.querySelector("[data-bot-pro-ended]")?.textContent).toBe("You no longer have access to BotsUpgrade");
    expect(host.querySelector("[data-bot-composer]")).toBeNull();
    act(() => host.querySelector<HTMLButtonElement>("[data-bot-file] button")!.click());
    await settle();
    expect(document.body.textContent).toContain("Saved report");
  });

  it("never clears a hold another window placed; the owner takes it over only by editing", async () => {
    act(() => root.render(createElement(TooltipProvider, null, createElement(BotView, {
      scope, summary, active: true, onOpenGeneral: vi.fn(), onReconnect: vi.fn(),
    }))));
    await settle();
    expect(host.querySelector(`[data-bot-queue-row='${heldElsewhere.id}']`)).not.toBeNull();
    await settle();
    expect(client.updateBotQueue).not.toHaveBeenCalled();

    // Explicit edit: no second hold, and the composer shows the queued text.
    act(() => { (host.querySelector(`[data-bot-queue-row='${heldElsewhere.id}'] [data-bot-queue-edit]`) as HTMLElement).click(); });
    expect(client.updateBotQueue).not.toHaveBeenCalled();
    expect((host.querySelector("[data-bot-input]") as HTMLTextAreaElement).value).toBe("Also check refunds");

    // Cancel releases it against the revision the service confirms now.
    client.getBotMessages.mockResolvedValue({ messages: [], nextAfter: null, queue: [{ ...heldElsewhere, revision: 10 }], lifecycle: "active", activity: "idle" });
    act(() => {
      host.querySelector("[data-bot-input]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await settle();
    expect(client.updateBotQueue).toHaveBeenCalledWith(ORG, BOT, heldElsewhere.id, { expectedRevision: 10, editing: false });
  });

  it("does not open a late file once the page is inactive", async () => {
    let resolveFile!: (value: { name: string; markdown: string }) => void;
    client.getBotMessages.mockResolvedValue({
      messages: [{ id: "t1:reply", role: "bot", text: "Notes", createdAt: summary.updatedAt, file: { id: "55555555-5555-4555-8555-555555555555", name: "notes.md" } }],
      nextAfter: null, queue: [], lifecycle: "active", activity: "idle",
    });
    client.getBotFile.mockImplementation(() => new Promise((resolve) => { resolveFile = resolve; }));
    const view = (active: boolean) => createElement(TooltipProvider, null, createElement(BotView, {
      scope, summary, active, onOpenGeneral: vi.fn(), onReconnect: vi.fn(),
    }));
    act(() => root.render(view(true)));
    await settle();
    act(() => { host.querySelector<HTMLButtonElement>("[data-bot-file] button")!.click(); });
    expect(client.getBotFile).toHaveBeenCalledTimes(1);
    act(() => root.render(view(false)));
    await act(async () => { resolveFile({ name: "notes.md", markdown: "# Notes" }); await Promise.resolve(); });
    expect(document.querySelector("[role='dialog']")).toBeNull();
  });

  const FILE = "55555555-5555-4555-8555-555555555555";
  const withFile = () => client.getBotMessages.mockResolvedValue({
    messages: [{ id: "t1:reply", role: "bot", text: "Notes", createdAt: summary.updatedAt, file: { id: FILE, name: "secret-plan.md" } }],
    nextAfter: null, queue: [], lifecycle: "active", activity: "idle",
  });
  const openTheFile = async (status: number, message = "You no longer have access to a repository this file was read from.") => {
    withFile();
    client.getBotFile.mockRejectedValue(new ControlPlaneError(status, "x", message));
    act(() => root.render(createElement(TooltipProvider, null, createElement(BotView, {
      scope, summary, active: true, onOpenGeneral: vi.fn(), onReconnect: vi.fn(),
    }))));
    await settle();
    expect(host.querySelector("[data-bot-file-denied]")).toBeNull();
    act(() => { host.querySelector<HTMLButtonElement>("[data-bot-file] button")!.click(); });
    await settle();
  };

  it("names nothing of a file once Open was refused for lack of access", async () => {
    await openTheFile(403);
    const card = host.querySelector("[data-bot-file-denied]")!;
    expect(card.textContent).toBe("File unavailableYou don’t have access to where it’s stored.");
    expect(card.querySelector("button")).toBeNull();
    expect(host.innerHTML).not.toContain("secret-plan");
    expect(toast.error).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Notes");
  });

  it("keeps saying so while the conversation is read again and after another Bot, until the file opens again", async () => {
    await openTheFile(403);
    const again = () => act(async () => { botHistoryCache.invalidate(botKey(scope, BOT)); });
    await again();
    await settle();
    expect(host.querySelector("[data-bot-file-denied]")).not.toBeNull();
    act(() => root.render(createElement("div")));
    act(() => root.render(createElement(TooltipProvider, null, createElement(BotView, {
      scope, summary, active: true, onOpenGeneral: vi.fn(), onReconnect: vi.fn(),
    }))));
    await settle();
    expect(host.querySelector("[data-bot-file-denied]")).not.toBeNull();
    expect(host.innerHTML).not.toContain("secret-plan");
    client.getBotFile.mockResolvedValue({ name: "secret-plan.md", markdown: "# Plan" });
    await again();
    await settle();
    expect(host.querySelector("[data-bot-file-denied]")).toBeNull();
    expect(host.querySelector("[data-bot-file]")?.textContent).toContain("secret-plan.md");
    // Asking is quiet: nothing opens, and nothing is said.
    expect(document.querySelector("[role='dialog']")).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([404, 401, 500])("keeps the file's card and its short notice after %i", async (status) => {
    await openTheFile(status, "That file is no longer available.");
    expect(host.querySelector("[data-bot-file-denied]")).toBeNull();
    expect(host.querySelector("[data-bot-file]")?.textContent).toContain("secret-plan.md");
    expect(toast.error).toHaveBeenCalledWith("That file is no longer available.");
  });

  it("says from when the conversation is while the computer is offline, and nothing once it is back", async () => {
    withFile();
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    try {
      await renderView();
      expect(host.querySelector("[data-bot-offline]")).toBeNull();
      onLine.mockReturnValue(false);
      client.getBotMessages.mockRejectedValue(new TypeError("Failed to fetch"));
      act(() => { window.dispatchEvent(new Event("offline")); });
      expect(host.querySelector("[data-bot-offline]")?.textContent).toMatch(/^Offline · history from \d{1,2}:\d{2}/);
      expect(host.textContent).not.toContain("Couldn’t refresh");
      expect(host.textContent).toContain("Notes");
      onLine.mockReturnValue(true);
      act(() => { window.dispatchEvent(new Event("online")); });
      expect(host.querySelector("[data-bot-offline]")).toBeNull();
    } finally {
      onLine.mockRestore();
    }
  });

  it("says offline only once when a message couldn't go out", async () => {
    withFile();
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    client.sendBotMessage.mockRejectedValue(new TypeError("Failed to fetch"));
    try {
      const input = await renderView();
      expect(host.querySelector("[data-bot-offline]")).not.toBeNull();
      typeInto(input, "Check refunds");
      pressEnter(input);
      await settle();
      expect(host.querySelector("[data-bot-pending='blocker']")?.textContent).toContain("You’re offline");
      expect(host.querySelector("[data-bot-offline]")).toBeNull();
    } finally {
      onLine.mockRestore();
    }
  });

  it("while paused keeps the draft editable, blocks a new send and keeps Resume and queue edits", async () => {
    const queued = { id: "66666666-6666-4666-8666-666666666666", text: "Check refunds", revision: 5, editing: false };
    client.getBotMessages.mockResolvedValue({ messages: [], nextAfter: null, queue: [queued], lifecycle: "paused", activity: "idle" });
    act(() => root.render(createElement(TooltipProvider, null, createElement(BotView, {
      scope, summary: { ...summary, lifecycle: "paused" }, active: true, onOpenGeneral: vi.fn(), onReconnect: vi.fn(),
    }))));
    await settle();
    const input = host.querySelector<HTMLTextAreaElement>("[data-bot-input]")!;
    const type = (text: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const enter = () => act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });

    // Resume heads the queue card; Send isn't offered.
    expect(host.querySelector("[data-bot-pending='queue'] [data-bot-pending-action='resume']")).not.toBeNull();
    expect(host.querySelector("[data-bot-pending-action='send']")).toBeNull();

    type("Also check taxes");
    expect(input.disabled).toBe(false);
    expect(input.value).toBe("Also check taxes");
    expect(host.querySelector<HTMLButtonElement>("[data-bot-send]")!.disabled).toBe(true);
    enter();
    await settle();
    expect(client.sendBotMessage).not.toHaveBeenCalled();
    expect(input.value).toBe("Also check taxes");
    expect(host.querySelector("[data-bot-pending='blocker']")).toBeNull();

    // Editing an existing queued message still saves.
    type("");
    act(() => { host.querySelector<HTMLElement>(`[data-bot-queue-row='${queued.id}'] [data-bot-queue-edit]`)!.click(); });
    await settle();
    expect(client.updateBotQueue).toHaveBeenCalledWith(ORG, BOT, queued.id, { expectedRevision: 5, editing: true });
    client.getBotMessages.mockResolvedValue({ messages: [], nextAfter: null, queue: [{ ...queued, revision: 6, editing: true }], lifecycle: "paused", activity: "idle" });
    expect(input.value).toBe("Check refunds");
    expect(host.querySelector<HTMLButtonElement>("[data-bot-send]")!.disabled).toBe(false);
    type("Check refunds and taxes");
    enter();
    await settle();
    expect(client.updateBotQueue).toHaveBeenLastCalledWith(ORG, BOT, queued.id, { expectedRevision: 6, text: "Check refunds and taxes", editing: false });
    expect(client.sendBotMessage).not.toHaveBeenCalled();
  });

  const openDetails = async (projectId: string | null) => {
    client.getBot.mockResolvedValue({
      ...summary, organizationId: ORG, ownerUserId: "user", projectId, instructions: null,
      agent: "claude", model: "claude-opus-5-5", effort: "high", fast: false, createdAt: summary.updatedAt,
    });
    client.getBotMessages.mockResolvedValue({ messages: [], nextAfter: null, queue: [], lifecycle: "active", activity: "idle" });
    act(() => root.render(createElement(TooltipProvider, null, createElement(BotView, {
      scope, summary, active: true, onOpenGeneral: vi.fn(), onReconnect: vi.fn(),
    }))));
    await settle();
    act(() => { host.querySelector<HTMLButtonElement>("[data-bot-name-pill]")!.click(); });
    await settle();
    return document.querySelector("[data-bot-details]")!.textContent;
  };

  it("shows no project row for a project-independent Bot and never reads the project list", async () => {
    const details = await openDetails(null);
    expect([...document.querySelectorAll("[data-bot-details] dt")].map((term) => term.textContent)).toEqual(["Machine", "Model"]);
    expect(details).not.toMatch(/project|repositor/i);
    expect(projects.getCloudProjects).not.toHaveBeenCalled();
  });

  it("still shows a legacy project-scoped Bot's project and repositories", async () => {
    const project = "77777777-7777-4777-8777-777777777777";
    projects.getCloudProjects.mockResolvedValue({ projects: [{ id: project, name: "Ledger", repositories: [{ repository: "acme/ledger" }] }] });
    const details = await openDetails(project);
    expect([...document.querySelectorAll("[data-bot-details] dt")].map((term) => term.textContent)).toEqual(["Project", "Repositories", "Machine", "Model"]);
    expect(details).toContain("Ledger");
    expect(details).toContain("acme/ledger");
    expect(projects.getCloudProjects).toHaveBeenCalledTimes(1);
  });

  it("describes a lost machine without a checkout for a project-independent Bot", async () => {
    client.getBot.mockResolvedValue({
      ...summary, organizationId: ORG, ownerUserId: "user", projectId: null, instructions: null,
      agent: "claude", model: "claude-opus-5-5", effort: "high", fast: false, createdAt: summary.updatedAt,
    });
    client.getBotMessages.mockResolvedValue({ messages: [], nextAfter: null, queue: [], lifecycle: "active", activity: "failed", recovery: "replace" });
    act(() => root.render(createElement(TooltipProvider, null, createElement(BotView, {
      scope, summary: { ...summary, activity: "failed" }, active: true, onOpenGeneral: vi.fn(), onReconnect: vi.fn(),
    }))));
    await settle();
    const card = host.querySelector("[data-bot-pending='recovery']")!.textContent;
    expect(card).toContain("Recovery starts a new Cloud machine.");
    expect(card).not.toContain("checkout");
    expect(projects.getCloudProjects).not.toHaveBeenCalled();
  });

  const LEGACY = "77777777-7777-4777-8777-777777777777";
  const profileWith = (projectId: string | null) => ({
    ...summary, organizationId: ORG, ownerUserId: "user", projectId, instructions: null,
    agent: "claude", model: "claude-opus-5-5", effort: "high", fast: false, createdAt: summary.updatedAt,
  });
  const renderLost = async () => {
    client.getBotMessages.mockResolvedValue({ messages: [], nextAfter: null, queue: [], lifecycle: "active", activity: "failed", recovery: "replace" });
    act(() => root.render(createElement(TooltipProvider, null, createElement(BotView, {
      scope, summary: { ...summary, activity: "failed" }, active: true, onOpenGeneral: vi.fn(), onReconnect: vi.fn(),
    }))));
    await settle();
  };
  const recover = () => host.querySelector<HTMLButtonElement>("[data-bot-pending='recovery'] [data-bot-pending-action='retry']")!;
  const detailTerms = () => [...document.querySelectorAll("[data-bot-details] dt")].map((term) => term.textContent);
  const openPill = async () => {
    act(() => { host.querySelector<HTMLButtonElement>("[data-bot-name-pill]")!.click(); });
    await settle();
  };

  const typeInto = (input: HTMLTextAreaElement, text: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const pressEnter = (input: HTMLTextAreaElement) => act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  const lostHistory = (recovery: "replace" | "restart" | null, queue: unknown[] = []) =>
    ({ messages: [], nextAfter: null, queue, lifecycle: "active", activity: recovery ? "failed" : "idle", recovery });
  const renderView = async (onReconnect = vi.fn()) => {
    act(() => root.render(createElement(TooltipProvider, null, createElement(BotView, {
      scope, summary, active: true, onOpenGeneral: vi.fn(), onReconnect,
    }))));
    await settle();
    return host.querySelector<HTMLTextAreaElement>("[data-bot-input]")!;
  };

  it.each(["replace", "restart"] as const)("sends nothing while the machine needs recovery (%s), keeps the draft and says so", async (recovery) => {
    client.getBotMessages.mockResolvedValue(lostHistory(recovery));
    const input = await renderView();
    expect(input.placeholder).toBe("Recover to send");
    typeInto(input, "Also check taxes");
    expect(input.disabled).toBe(false);
    expect(host.querySelector<HTMLButtonElement>("[data-bot-send]")!.disabled).toBe(true);
    pressEnter(input);
    await settle();
    expect(client.sendBotMessage).not.toHaveBeenCalled();
    expect(input.value).toBe("Also check taxes");
    expect(host.querySelector("[data-bot-pending='recovery'] [data-bot-pending-action='retry']")).not.toBeNull();

    // Recovered: the same draft can go out.
    client.getBotMessages.mockResolvedValue(lostHistory(null));
    act(() => { botHistoryCache.invalidate(botKey(scope, BOT)); });
    await settle();
    expect(input.placeholder).toBe("Message Scout");
    expect(input.value).toBe("Also check taxes");
    expect(host.querySelector<HTMLButtonElement>("[data-bot-send]")!.disabled).toBe(false);
  });

  it("says when Restore failed, wakes and sends nothing, and restores on Retry", async () => {
    const archived = { ...summary, organizationId: ORG, ownerUserId: "user", projectId: null, instructions: null, lifecycle: "archived" as const,
      agent: "claude", model: "claude-opus-5-5", effort: "high", fast: false, createdAt: summary.updatedAt };
    client.getBot.mockResolvedValue(archived as never);
    client.getBotMessages.mockResolvedValue({ messages: [], nextAfter: null, queue: [], lifecycle: "archived", activity: "sleeping" });
    client.performBotAction.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    act(() => root.render(createElement(TooltipProvider, null, createElement(BotView, {
      scope, summary: { ...summary, lifecycle: "archived" }, active: true, onOpenGeneral: vi.fn(), onReconnect: vi.fn(),
    }))));
    await settle();
    const bar = () => host.querySelector("[data-bot-restore]");
    act(() => { bar()!.querySelector<HTMLButtonElement>("[data-bot-restore-action]")!.click(); });
    await settle();
    expect(bar()!.textContent).toBe("Couldn’t restore ScoutRetry");
    expect(toast.error).not.toHaveBeenCalled();
    act(() => { bar()!.querySelector("button")!.click(); });
    await settle();
    expect(client.performBotAction.mock.calls).toEqual([[ORG, BOT, "restore", 4], [ORG, BOT, "restore", 4]]);
    expect(client.sendBotMessage).not.toHaveBeenCalled();
    expect(bar()!.textContent).toBe("Scout is archivedRestore");
  });

  it("still saves an edit to a queued message while the machine needs recovery", async () => {
    const queued = { id: "66666666-6666-4666-8666-666666666666", text: "Check refunds", revision: 5, editing: false };
    client.getBotMessages.mockResolvedValue(lostHistory("replace", [queued]));
    const input = await renderView();
    act(() => { host.querySelector<HTMLElement>(`[data-bot-queue-row='${queued.id}'] [data-bot-queue-edit]`)!.click(); });
    client.getBotMessages.mockResolvedValue(lostHistory("replace", [{ ...queued, revision: 6, editing: true }]));
    await settle();
    expect(input.placeholder).toBe("Edit queued message");
    typeInto(input, "Check refunds and taxes");
    pressEnter(input);
    await settle();
    expect(client.updateBotQueue).toHaveBeenLastCalledWith(ORG, BOT, queued.id, { expectedRevision: 6, text: "Check refunds and taxes", editing: false });
    expect(client.sendBotMessage).not.toHaveBeenCalled();
  });

  it("keeps Recover in reach, and the message, when the machine was lost as it was sent", async () => {
    client.getBotMessages.mockResolvedValue(lostHistory(null));
    const input = await renderView();
    client.sendBotMessage.mockRejectedValue(new ControlPlaneError(409, "bot_parent_unavailable", "Recover the Bot's machine before sending."));
    client.getBotMessages.mockResolvedValue(lostHistory("restart"));
    typeInto(input, "Also check taxes");
    pressEnter(input);
    await settle();
    expect(client.sendBotMessage).toHaveBeenCalledTimes(1);
    const card = host.querySelector("[data-bot-pending]")!;
    expect(card.getAttribute("data-bot-pending")).toBe("recovery");
    expect(card.querySelectorAll("[data-bot-pending-action]")).toHaveLength(1);
    expect(card.querySelector("[data-bot-pending-action]")!.textContent).toContain("Recover");
    const row = card.querySelector("[data-bot-queue-row='held']")!;
    expect(row.textContent).toContain("Also check taxes");

    // Editing it joins what was typed since; nothing is lost.
    typeInto(input, "And refunds");
    act(() => { row.querySelector<HTMLElement>("[data-bot-queue-edit]")!.click(); });
    expect(input.value).toContain("Also check taxes");
    expect(input.value).toContain("And refunds");
  });

  it("never presents an unread profile as project-free and holds replacement until it loads", async () => {
    client.getBot.mockImplementation(() => new Promise(() => {}));
    await renderLost();
    const card = host.querySelector("[data-bot-pending='recovery']")!.textContent;
    expect(card).toContain("The old checkout and its uncommitted files can’t be recovered.");
    expect(recover().getAttribute("aria-disabled")).toBe("true");
    act(() => { recover().click(); });
    expect(client.performBotAction).not.toHaveBeenCalled();
    await openPill();
    expect(document.querySelector("[data-bot-details] [aria-busy='true']")).not.toBeNull();
    expect(document.querySelector("[data-bot-details]")!.textContent).not.toContain("Any eligible");
    expect(projects.getCloudProjects).not.toHaveBeenCalled();
  });

  it("offers a retry when the profile can't be read, and keeps replacement held", async () => {
    client.getBot.mockRejectedValue(new Error("offline"));
    await renderLost();
    expect(recover().getAttribute("aria-disabled")).toBe("true");
    expect(host.querySelector("[data-bot-pending='recovery']")!.textContent).toContain("old checkout");
    await openPill();
    const retry = document.querySelector<HTMLElement>("[data-bot-details] [data-bot-profile-retry] button")!;
    expect(retry).not.toBeNull();
    const calls = client.getBot.mock.calls.length;
    client.getBot.mockResolvedValue(profileWith(null));
    act(() => { retry.click(); });
    await settle();
    expect(client.getBot.mock.calls.length).toBeGreaterThan(calls);
    expect(detailTerms()).toEqual(["Machine", "Model"]);
    expect(recover().getAttribute("aria-disabled")).toBeNull();
    expect(projects.getCloudProjects).not.toHaveBeenCalled();
  });

  it("keeps a scoped legacy Bot's checkout warning and allows replacement once its scope is confirmed", async () => {
    client.getBot.mockResolvedValue(profileWith(LEGACY));
    projects.getCloudProjects.mockResolvedValue({ projects: [{ id: LEGACY, name: "Ledger", repositories: [{ repository: "acme/ledger" }] }] });
    await renderLost();
    const card = host.querySelector("[data-bot-pending='recovery']")!.textContent;
    expect(card).toContain("The old checkout and its uncommitted files can’t be recovered.");
    expect(card).toContain("for Ledger");
    expect(recover().getAttribute("aria-disabled")).toBeNull();
  });

  it("lets a confirmed project-free Bot recover without a project read", async () => {
    client.getBot.mockResolvedValue(profileWith(null));
    await renderLost();
    expect(host.querySelector("[data-bot-pending='recovery']")!.textContent).not.toContain("checkout");
    expect(recover().getAttribute("aria-disabled")).toBeNull();
    await openPill();
    expect(detailTerms()).toEqual(["Machine", "Model"]);
    expect(document.querySelector("[data-bot-details] [aria-busy='true']")).toBeNull();
    expect(projects.getCloudProjects).not.toHaveBeenCalled();
  });

  it("offers Archive beside a new machine, asks first, and keeps the queue", async () => {
    client.getBot.mockResolvedValue(profileWith(null));
    client.getBotMessages.mockResolvedValue(lostHistory("replace", [{ id: "66666666-6666-4666-8666-666666666666", text: "Check refunds", revision: 5, editing: false }]));
    await renderView();
    const archive = host.querySelector<HTMLButtonElement>("[data-bot-pending='recovery'] [data-bot-pending-action='archive']")!;
    expect(archive.textContent).toBe("Archive");
    act(() => archive.click());
    expect(client.performBotAction).not.toHaveBeenCalled();
    const confirm = document.querySelector("[data-bot-confirm='archive']")!;
    expect(confirm.textContent).toContain("its queued messages are kept");
    act(() => { confirm.querySelector<HTMLButtonElement>("[data-bot-confirm-action='archive']")!.click(); });
    await settle();
    expect(client.performBotAction.mock.calls).toEqual([[ORG, BOT, "archive", 4]]);
    expect(client.removeBotQueueItem).not.toHaveBeenCalled();
    expect(document.querySelector("[data-bot-confirm='archive']")).toBeNull();
  });

  it("offers only Recover while the same machine can come back", async () => {
    client.getBotMessages.mockResolvedValue(lostHistory("restart"));
    await renderView();
    expect(host.querySelector("[data-bot-pending-action='retry']")).not.toBeNull();
    expect(host.querySelector("[data-bot-pending-action='archive']")).toBeNull();
  });

  it("offers no Retry while sending is switched off, and puts the message back beside what was typed since", async () => {
    client.getBotMessages.mockResolvedValue(lostHistory(null));
    const input = await renderView();
    client.sendBotMessage.mockRejectedValue(new ControlPlaneError(409, "bot_delivery_unavailable", ""));
    typeInto(input, "Also check taxes");
    pressEnter(input);
    await settle();
    const card = host.querySelector("[data-bot-pending='blocker']")!;
    expect(card.querySelector("[data-bot-pending-title]")!.textContent).toBe("Delivery isn’t available");
    expect(card.querySelector("[data-bot-pending-action]")).toBeNull();

    typeInto(input, "And refunds");
    act(() => { card.querySelector<HTMLElement>("[data-bot-queue-row='held'] [data-bot-queue-edit]")!.click(); });
    expect(input.value).toBe("And refunds\n\nAlso check taxes");
    expect(client.sendBotMessage).toHaveBeenCalledTimes(1);
  });

  it("never mixes a kept message into the queued one being edited", async () => {
    const queued = { id: "66666666-6666-4666-8666-666666666666", text: "Check refunds", revision: 5, editing: false };
    client.getBotMessages.mockResolvedValue(lostHistory(null, [queued]));
    const input = await renderView();
    client.sendBotMessage.mockRejectedValue(new ControlPlaneError(409, "bot_delivery_unavailable", ""));
    typeInto(input, "Also check taxes");
    pressEnter(input);
    await settle();
    const held = () => host.querySelector("[data-bot-queue-row='held']")!;
    expect(held().querySelector("[data-bot-queue-edit]")).not.toBeNull();
    act(() => { host.querySelector<HTMLElement>(`[data-bot-queue-row='${queued.id}'] [data-bot-queue-edit]`)!.click(); });
    await settle();
    expect(input.value).toBe("Check refunds");
    expect(held().textContent).toContain("Also check taxes");
    expect(held().querySelector("[data-bot-queue-edit]")).toBeNull();
  });

  const wakeRequest = { id: "88888888-8888-4888-8888-888888888888", role: "user", text: "Check the refunds", createdAt: summary.updatedAt, status: "failed", failureReason: "wake_failed" };
  const failedWake = (recovery: "replace" | "restart" | null, queue: unknown[] = []) =>
    ({ ...lostHistory(recovery, queue), messages: [wakeRequest], activity: "failed", failureReason: "wake_failed", hasRun: true });

  /** Answers as the service does: plain Recover cancels the unanswered message, Retry sends exactly the one it names, once. */
  const wakeService = (queue: unknown[] = []) => {
    let revision = 4;
    let page: Record<string, unknown> = failedWake("restart", queue);
    const settleAs = (status: string, activity: string) => {
      revision++;
      page = { ...failedWake(null, queue), activity, failureReason: null, messages: [{ ...wakeRequest, status, failureReason: undefined }] };
    };
    client.getBot.mockImplementation(async () => ({ ...summary, createdAt: summary.updatedAt, organizationId: ORG, ownerUserId: "user", projectId: null, instructions: null, agent: "claude", model: "claude-opus-5-5", effort: "high", fast: false, revision }));
    client.getBotMessages.mockImplementation(async () => page);
    client.performBotAction.mockImplementation(async () => settleAs("cancelled", "waking"));
    client.retryBotWake.mockImplementation((async (_org: string, _id: string, expected: number, messageId: string) => {
      if (expected !== revision || messageId !== wakeRequest.id) throw new ControlPlaneError(409, "bot_revision_conflict", "This Bot changed. Reload it before continuing.");
      settleAs("waking", "waking");
    }) as never);
    return { settleAs, touch: () => { revision++; } };
  };
  const wakeCard = () => host.querySelector("[data-bot-pending='wake']");
  const wakeRetry = () => wakeCard()!.querySelector<HTMLButtonElement>("[data-bot-pending-action='retry']")!;

  it("keeps the failed wake message in Personal history while Pro is inactive", async () => {
    client.getBotMessages.mockResolvedValue({ ...failedWake("restart"), proRequired: true });
    await renderView();
    expect(wakeCard()).toBeNull();
    expect(host.querySelector("[data-bot-user-message]")?.textContent).toContain(wakeRequest.text);
    expect(host.querySelector("[data-bot-thread] button")).toBeNull();
    expect(host.querySelector("[data-bot-pro-ended]")).not.toBeNull();
    expect(host.querySelector("[data-bot-input]")).toBeNull();
    expect(client.sendBotMessage).not.toHaveBeenCalled();
    expect(client.retryBotWake).not.toHaveBeenCalled();
  });

  it("keeps the first request in the setup card and retries it by ID without a second send", async () => {
    const request = { ...wakeRequest, failureReason: "start_failed" };
    client.getBotMessages.mockResolvedValue({ ...lostHistory("replace", [heldElsewhere]), messages: [request],
      hasRun: false, failureReason: "start_failed" });
    const settings = vi.fn();
    const input = await renderView(settings);
    expect(wakeCard()?.textContent).toContain("Couldn’t set up");
    const section = vi.spyOn(settingsNavigation, "requestUserSettingsSection").mockImplementation(() => {});
    try {
      const open = wakeCard()!.querySelector<HTMLButtonElement>("[data-bot-pending-action='review']")!;
      expect(open.textContent).toBe("Open setup");
      act(() => open.click());
      expect(section).toHaveBeenCalledWith("cloud-computer");
      expect(settings).toHaveBeenCalledOnce();
    } finally {
      section.mockRestore();
    }
    expect([...wakeCard()!.querySelectorAll("[data-bot-queue-row]")].map(row => row.textContent))
      .toEqual([request.text, heldElsewhere.text]);
    expect(host.querySelector("[data-bot-user-message]")).toBeNull();
    typeInto(input, "Draft");
    pressEnter(input);
    act(() => { wakeRetry().click(); wakeRetry().click(); });
    await settle();
    expect(client.retryBotWake.mock.calls).toEqual([[ORG, BOT, 4, request.id]]);
    expect(client.performBotAction).not.toHaveBeenCalled();
    expect(client.sendBotMessage).not.toHaveBeenCalled();
    expect(input.value).toBe("Draft");
  });

  it("says that the Bot didn't wake and keeps the message in the card, where it can't be changed", async () => {
    wakeService([{ id: "66666666-6666-4666-8666-666666666666", text: "Then taxes", revision: 5, editing: false }]);
    const input = await renderView();
    const card = wakeCard()!;
    expect(card.querySelector("[data-bot-pending-title]")!.textContent).toBe("Scout didn’t wake");
    expect([...card.querySelectorAll("[data-bot-queue-row]")].map((row) => row.textContent)).toEqual(["Check the refunds", "Then taxes"]);
    expect(card.querySelector(`[data-bot-queue-row='${wakeRequest.id}'] button`)).toBeNull();
    expect(host.querySelector("[data-bot-user-message]")).toBeNull();

    expect(input.placeholder).toBe("Message Scout");
    typeInto(input, "And taxes");
    pressEnter(input);
    await settle();
    expect(client.sendBotMessage).not.toHaveBeenCalled();
    expect(input.value).toBe("And taxes");
  });

  it("names the message on Retry, so the Bot answers it, and sends nothing itself", async () => {
    wakeService();
    await renderView();
    act(() => { wakeRetry().click(); });
    await settle();
    expect(client.retryBotWake.mock.calls).toEqual([[ORG, BOT, 4, wakeRequest.id]]);
    expect(client.performBotAction).not.toHaveBeenCalled();
    expect(client.sendBotMessage).not.toHaveBeenCalled();
    expect(wakeCard()).toBeNull();
    const shown = host.querySelectorAll("[data-bot-user-message]");
    expect([...shown].map((message) => message.textContent)).toEqual(["Check the refunds"]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("asks only once on a double click, and offers nothing until the Bot is read again", async () => {
    wakeService();
    await renderView();
    const button = wakeRetry();
    act(() => { button.click(); button.click(); });
    act(() => { button.click(); });
    await settle();
    expect(client.retryBotWake).toHaveBeenCalledTimes(1);
    expect(client.sendBotMessage).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(wakeCard()).toBeNull();
  });

  it("uses the revision it read after a refusal for the next Retry", async () => {
    const service = wakeService();
    await renderView();
    service.touch();
    act(() => { wakeRetry().click(); });
    await settle();
    expect(toast.error.mock.calls).toEqual([["Scout changed. Check it and try again."]]);
    act(() => { wakeRetry().click(); });
    await settle();
    expect(client.retryBotWake.mock.calls.map((call) => (call as unknown[])[2])).toEqual([4, 5]);
    expect(wakeCard()).toBeNull();
  });

  it.each([
    ["an older service doesn't know this Retry", new ControlPlaneError(400, "invalid_request", "Invalid request"), "Couldn’t wake Scout"],
    ["the answer is lost", new Error("Failed to fetch"), "Couldn’t wake Scout"],
    ["another window changed the Bot", new ControlPlaneError(409, "bot_revision_conflict", "This Bot changed. Reload it before continuing."), "Scout changed. Check it and try again."],
  ])("says so and keeps the message when %s", async (_name, error, words) => {
    wakeService();
    client.retryBotWake.mockRejectedValue(error as never);
    await renderView();
    const reads = client.getBotMessages.mock.calls.length, profiles = client.getBot.mock.calls.length;
    act(() => { wakeRetry().click(); });
    await settle();
    expect(toast.error.mock.calls).toEqual([[words]]);
    expect(wakeCard()!.textContent).toContain("Check the refunds");
    expect(client.getBotMessages.mock.calls.length).toBeGreaterThan(reads);
    expect(client.getBot.mock.calls.length).toBeGreaterThan(profiles);
    expect(client.performBotAction).not.toHaveBeenCalled();
    expect(client.sendBotMessage).not.toHaveBeenCalled();
  });

  it("shows what really happened when Retry worked but its answer was lost", async () => {
    const service = wakeService();
    client.retryBotWake.mockImplementation((async () => { service.settleAs("waking", "waking"); throw new Error("Failed to fetch"); }) as never);
    await renderView();
    act(() => { wakeRetry().click(); });
    await settle();
    expect(wakeCard()).toBeNull();
    expect(host.querySelector("[data-bot-user-message]")!.textContent).toBe("Check the refunds");
    expect(client.sendBotMessage).not.toHaveBeenCalled();
  });

  it("keeps Recover when no message can be named", async () => {
    client.getBotMessages.mockResolvedValue({ ...failedWake("restart"), messages: [{ ...wakeRequest, failureReason: undefined }] });
    await renderView();
    expect(wakeCard()).toBeNull();
    expect(host.querySelector("[data-bot-pending-title]")!.textContent).toBe("Scout’s machine stopped");
  });

  it("offers no Retry when the machine can't be started again, and sends nothing into it", async () => {
    client.getBotMessages.mockResolvedValue(failedWake(null));
    const input = await renderView();
    const card = host.querySelector("[data-bot-pending='wake']")!;
    expect(card.textContent).toContain("Scout didn’t wake");
    expect(host.querySelector("[data-bot-pending-action], [data-bot-turn-failure]")).toBeNull();
    typeInto(input, "And taxes");
    pressEnter(input);
    await settle();
    expect(client.sendBotMessage).not.toHaveBeenCalled();
    expect(input.value).toBe("And taxes");
  });

  it("keeps the new-machine card when the wake failed because the machine is gone", async () => {
    client.getBotMessages.mockResolvedValue(failedWake("replace"));
    await renderView();
    expect(host.querySelector("[data-bot-pending]")!.getAttribute("data-bot-pending")).toBe("recovery");
    expect(host.querySelector("[data-bot-user-message]")!.textContent).toContain("Check the refunds");
  });

  it("has an error card without Retry above Recover with an older service", async () => {
    const { failureReason: _reason, ...plain } = wakeRequest;
    client.getBotMessages.mockResolvedValue({ ...lostHistory("restart"), messages: [plain] });
    await renderView();
    expect(host.querySelector("[data-bot-pending-title]")!.textContent).toBe("Scout’s machine stopped");
    const card = host.querySelector("[data-bot-turn-failure]")!;
    expect(card.textContent).toBe("The agent could not complete this request.");
  });
});
