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
  getBotFile: vi.fn(),
  getBotResult: vi.fn(),
  sendBotMessage: vi.fn(),
  listBots: vi.fn(),
  getBotOptions: vi.fn(),
  updateBot: vi.fn(),
}));
vi.mock("../../../platform/cloud-bots", () => client);
vi.mock("../../../platform/cloud-github-levels", () => ({ getCloudProjects: vi.fn(async () => ({ projects: [] })) }));

import type { BotSummary } from "../../../platform/cloud-bots";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { AVATAR_COLORS } from "../avatar";
import { BotView } from "../bot-view";
import { botHistoryCache, botProfileCache } from "../bots-data";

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
  for (const fn of Object.values(client)) fn.mockClear();
  botHistoryCache.clear();
  botProfileCache.clear();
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
  it("never clears a hold another window placed; the owner takes it over only by editing", async () => {
    act(() => root.render(createElement(TooltipProvider, null, createElement(BotView, {
      scope, summary, active: true, onOpenGeneral: vi.fn(), onReconnect: vi.fn(), onGone: vi.fn(),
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
      scope, summary, active, onOpenGeneral: vi.fn(), onReconnect: vi.fn(), onGone: vi.fn(),
    }));
    act(() => root.render(view(true)));
    await settle();
    act(() => { host.querySelector<HTMLButtonElement>("[data-bot-file] button")!.click(); });
    expect(client.getBotFile).toHaveBeenCalledTimes(1);
    act(() => root.render(view(false)));
    await act(async () => { resolveFile({ name: "notes.md", markdown: "# Notes" }); await Promise.resolve(); });
    expect(document.querySelector("[role='dialog']")).toBeNull();
  });
});
