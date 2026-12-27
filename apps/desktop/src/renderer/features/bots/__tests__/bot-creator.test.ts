// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "33333333-3333-4333-8333-333333333333";
const client = vi.hoisted(() => ({ getBotOptions: vi.fn(), createBot: vi.fn(), getBot: vi.fn(), listBots: vi.fn() }));
const projects = vi.hoisted(() => ({ getCloudProjects: vi.fn() }));
vi.mock("../../../platform/cloud-bots", () => client);
vi.mock("../../../platform/cloud-github-levels", () => projects);
const connections = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("../../settings/cloud-provider-connection", async (original) => ({
  ...await original<typeof import("../../settings/cloud-provider-connection")>(),
  readCloudOrganizationConnections: connections.read,
}));

import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { BotCreator } from "../bot-creator";
import { botsListCache, clearBotsScope, scopeKey } from "../bots-data";
import { forgetBotsScope, updateBotsNav } from "../bots-nav";
import { clearCloudProviderConnections, cloudOrganizationConnectionsCache } from "../../settings/cloud-provider-connection";
import { subscribeUserSettingsSection } from "../../settings/settings-navigation";
import { settingsOwnerKey } from "../../settings/settings-scope";
import { useWorkspaceStore } from "../../../state/workspace-store";
import { ControlPlaneError } from "../../team/control-plane";

const scope = { userId: "user", organizationId: ORG };
const options = { agents: [{ id: "claude", defaultModel: "opus", models: [
  { id: "opus", label: "Claude Opus 5.5", effortLevels: ["low", "high"], defaultEffort: "high", supportsFast: false },
] }] };
const cursorAgent = { id: "cursor", defaultModel: "auto", models: [
  { id: "auto", label: "Auto", effortLevels: [], defaultEffort: null, supportsFast: false },
] };
const connected = (...providers: string[]) => ({
  credentials: [],
  connections: ["claude", "codex", "cursor"].map((provider) => ({
    provider, revision: 1, credentialId: null, models: [], connected: providers.includes(provider),
  })),
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  clearBotsScope(scope);
  forgetBotsScope(scopeKey(scope));
  clearCloudProviderConnections();
  connections.read.mockReset().mockResolvedValue(connected("claude"));
  client.getBotOptions.mockReset().mockResolvedValue(options);
  client.createBot.mockReset();
  projects.getCloudProjects.mockReset();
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

describe("BotCreator", () => {
  it("loads organization models at once and creates a Bot without a project", async () => {
    const onCreated = vi.fn();
    client.createBot.mockImplementation(async (_org: string, input: object) => ({ ...input, id: "b", projectId: null }));
    act(() => root.render(createElement(TooltipProvider, null, createElement(BotCreator, {
      scope, organizationName: "Acme", open: true, onOpenChange: vi.fn(), onCreated,
    }))));
    await settle();
    const creator = document.querySelector("[data-bots-creator]")!;
    expect(client.getBotOptions).toHaveBeenCalledWith(ORG);
    expect(projects.getCloudProjects).not.toHaveBeenCalled();
    expect(creator.querySelector("[data-bots-project-trigger]")).toBeNull();
    expect(creator.querySelector("[data-bots-creator-projects]")).toBeNull();
    expect([...creator.querySelectorAll("dt")].map((term) => term.textContent)).toEqual(["Machine", "Model"]);
    expect(creator.textContent).not.toMatch(/project/i);
    const create = creator.querySelector<HTMLButtonElement>("[data-bots-create]")!;
    expect(create.getAttribute("aria-disabled")).toBeNull();

    act(() => { create.click(); });
    await settle();
    const [org, input] = client.createBot.mock.calls[0]!;
    expect(org).toBe(ORG);
    expect(input).toMatchObject({ agent: "claude", model: "opus", effort: "high", fast: false, instructions: null });
    expect(Object.keys(input).filter((key) => key.startsWith("project"))).toEqual([]);
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ projectId: null }));
  });

  it("moves the gallery and keeps the preview on the selected tile's motion; Customize options stay still", async () => {
    act(() => root.render(createElement(TooltipProvider, null, createElement(BotCreator, {
      scope, organizationName: "Acme", open: true, onOpenChange: vi.fn(), onCreated: vi.fn(),
    }))));
    await settle();
    const preview = () => document.querySelector("[data-bots-creator-stage] canvas")!;
    expect(preview().hasAttribute("data-ambient")).toBe(false);
    // The preview follows the selected tile's motion, and a pick moves it to the new tile.
    const selected = () => document.querySelector<HTMLElement>("[role='radiogroup'][aria-label='Shape'] [role='radio'][aria-checked='true']")!;
    expect(preview().getAttribute("data-follow")).toBe(selected().dataset.value);
    const other = document.querySelector<HTMLElement>("[role='radiogroup'][aria-label='Shape'] [role='radio'][aria-checked='false']")!;
    act(() => { other.click(); });
    await settle();
    expect(preview().getAttribute("data-follow")).toBe(other.dataset.value);
    const tiles = () => [...document.querySelectorAll("[role='radiogroup'][aria-label='Shape'] [data-slot='avatar-tile'] canvas")];
    expect(tiles()).toHaveLength(37);
    expect(tiles().every((tile) => tile.hasAttribute("data-ambient"))).toBe(true);
    expect(new Set(tiles().map((tile) => tile.getAttribute("data-motion")))).toEqual(new Set(["idle", "working"]));
    act(() => { document.querySelector<HTMLButtonElement>("[data-bots-customize]")!.click(); });
    await settle();
    expect(preview().getAttribute("data-follow")).toBe(other.dataset.value);
    expect(tiles().every((tile) => tile.hasAttribute("data-ambient"))).toBe(true);
    const options = [...document.querySelectorAll("[data-view='customize'] [data-slot='avatar-tile'] canvas")];
    expect(options.length).toBeGreaterThan(0);
    expect(options.every((tile) => tile.getAttribute("data-motion") === "still")).toBe(true);
  });

  it("opens with a freshly shuffled gallery", async () => {
    const order = async (random: number) => {
      vi.spyOn(Math, "random").mockReturnValue(random);
      act(() => root.render(createElement(TooltipProvider, null, createElement(BotCreator, {
        scope, organizationName: "Acme", open: true, onOpenChange: vi.fn(), onCreated: vi.fn(),
      }))));
      await settle();
      const shapes = [...document.querySelectorAll<HTMLElement>("[role='radiogroup'][aria-label='Shape'] [role='radio']")].map((tile) => tile.dataset.value);
      act(() => root.render(null));
      vi.restoreAllMocks();
      return shapes;
    };
    expect(await order(0.2)).not.toEqual(await order(0.7));
  });

  it("explains an organization with no models instead of waiting on a project", async () => {
    client.getBotOptions.mockResolvedValue({ agents: [] });
    act(() => root.render(createElement(TooltipProvider, null, createElement(BotCreator, {
      scope, organizationName: "Acme", open: true, onOpenChange: vi.fn(), onCreated: vi.fn(),
    }))));
    await settle();
    const creator = document.querySelector("[data-bots-creator]")!;
    expect(creator.querySelector("[data-bots-creator-hint]")!.textContent).toBe("No models are available to this organization");
    expect(creator.querySelector("[data-bots-create]")!.getAttribute("aria-disabled")).toBe("true");
    expect(creator.textContent).not.toContain("Choose a project");
  });

  const show = async (patch: { organizationName?: string | null; open?: boolean } = {}) => {
    act(() => root.render(createElement(TooltipProvider, null, createElement(BotCreator, {
      scope, organizationName: "Acme", open: true, onOpenChange: vi.fn(), onCreated: vi.fn(), ...patch,
    }))));
    await settle();
  };
  const creatorOf = () => document.querySelector("[data-bots-creator]")!;
  const hint = () => creatorOf().querySelector("[data-bots-creator-hint]")!.textContent;
  const create = () => creatorOf().querySelector<HTMLButtonElement>("[data-bots-create]")!;
  const connect = () => creatorOf().querySelector<HTMLButtonElement>("[data-bots-connect-agent]");
  const TODAY = "No models are available to this organization";

  describe("with no model for Bots", () => {
    beforeEach(() => { client.getBotOptions.mockResolvedValue({ agents: [] }); });

    it.each([
      ["only Codex is connected", ["codex"], "Acme", "You have only Codex connected in Acme, and Bots don’t run on it."],
      ["nothing is connected", [], "Acme", "You have no agent connected in Acme yet."],
      ["only Codex is connected in Personal", ["codex"], null, "You have only Codex connected, and Bots don’t run on it."],
      ["nothing is connected in Personal", [], null, "You have no agent connected yet."],
    ])("says so when %s, and offers the one way out", async (_case, providers, organizationName, sentence) => {
      connections.read.mockResolvedValue(connected(...providers));
      await show({ organizationName });
      expect(connections.read).toHaveBeenCalledWith(ORG);
      expect(hint()).toBe(sentence);
      expect(connect()!.textContent).toBe("Connect Claude or Cursor");
      expect(create().getAttribute("aria-disabled")).toBe("true");
      expect(create().getAttribute("aria-description")).toBe(sentence);
    });

    it("counts an expired connection as not connected", async () => {
      const expired = connected("codex");
      Object.assign(expired.connections[0]!, { credentialId: "66666666-6666-4666-8666-666666666666", connected: false });
      connections.read.mockResolvedValue(expired);
      await show();
      expect(hint()).toBe("You have only Codex connected in Acme, and Bots don’t run on it.");
    });

    it("keeps today's words while the connections load, when they can't be read, and for any other reason", async () => {
      connections.read.mockImplementation(() => new Promise(() => {}));
      await show();
      expect(hint()).toBe(TODAY);
      expect(connect()).toBeNull();
      act(() => root.render(null));

      clearCloudProviderConnections();
      connections.read.mockRejectedValue(new Error("offline"));
      await show();
      expect(hint()).toBe(TODAY);
      expect(connect()).toBeNull();
      act(() => root.render(null));

      // Connected, but without a model a Bot can use.
      clearCloudProviderConnections();
      connections.read.mockResolvedValue(connected("claude", "codex"));
      await show();
      expect(hint()).toBe(TODAY);
      expect(connect()).toBeNull();
    });

    it("opens Settings at Agents, and comes back to the same Bot with its models", async () => {
      connections.read.mockResolvedValue(connected("codex"));
      const dispatch = vi.spyOn(useWorkspaceStore.getState(), "dispatch").mockImplementation(() => {});
      const section = vi.fn();
      const unsubscribe = subscribeUserSettingsSection(section);
      updateBotsNav(scopeKey(scope), { creator: true });
      await show();
      const name = () => creatorOf().querySelector<HTMLInputElement>("[data-bots-creator-name]")!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name(), "Ledger watch");
        name().dispatchEvent(new Event("input", { bubbles: true }));
      });
      const picked = (label: string) => creatorOf().querySelector<HTMLElement>(`[role='radiogroup'][aria-label='${label}'] [role='radio'][aria-checked='true']`)!;
      act(() => { creatorOf().querySelector<HTMLElement>("[role='radiogroup'][aria-label='Shape'] [role='radio'][aria-checked='false']")!.click(); });
      act(() => { creatorOf().querySelector<HTMLElement>("[role='radiogroup'][aria-label='Colour'] [role='radio'][aria-checked='false']")!.click(); });
      const before = [picked("Shape").dataset.value, picked("Colour").getAttribute("aria-label")];

      act(() => { connect()!.click(); });
      expect(section).toHaveBeenCalledWith("providers");
      expect(dispatch).toHaveBeenCalledWith({ type: "SET_ACTIVE_PAGE", page: "settings" });
      unsubscribe();
      dispatch.mockRestore();
      await show({ open: false });
      expect(document.querySelector("[data-bots-creator]")).toBeNull();

      // Settings connects Cursor and publishes its own read; the models read before are old now.
      client.getBotOptions.mockResolvedValue({ agents: [cursorAgent] });
      connections.read.mockResolvedValue(connected("codex", "cursor"));
      await new Promise((resolve) => setTimeout(resolve, 2));
      act(() => { cloudOrganizationConnectionsCache.setData(settingsOwnerKey("user", ORG), connected("codex", "cursor") as never); });
      await show();
      expect(name().value).toBe("Ledger watch");
      expect([picked("Shape").dataset.value, picked("Colour").getAttribute("aria-label")]).toEqual(before);
      expect(connect()).toBeNull();
      expect(hint()).toBe("");
      expect(creatorOf().querySelector("[data-bot-model-trigger]")!.getAttribute("aria-label")).toBe("Model: Auto");
      expect(create().getAttribute("aria-disabled")).toBeNull();

      // Closing New Bot lets go of it: the next one starts fresh.
      updateBotsNav(scopeKey(scope), { creator: false });
      act(() => root.render(null));
      await show();
      expect(name().value).not.toBe("Ledger watch");
    });
  });

  describe("the agents it offers", () => {
    const menu = async () => {
      const trigger = creatorOf().querySelector<HTMLElement>("[data-bot-model-trigger]")!;
      act(() => { trigger.focus(); trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
      await settle();
    };
    const agents = async () => {
      const row = document.querySelector<HTMLElement>("[data-bot-model-row='agent']")!;
      act(() => { row.focus(); row.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
      await settle();
      return [...document.querySelectorAll<HTMLElement>("[data-bot-agent]")];
    };
    const label = () => creatorOf().querySelector("[data-bot-model-trigger]")!.getAttribute("aria-label");

    it("begins on Cursor and lists only Cursor when only Cursor is connected", async () => {
      client.getBotOptions.mockResolvedValue({ agents: [cursorAgent] });
      connections.read.mockResolvedValue(connected("cursor"));
      await show();
      expect(label()).toBe("Model: Auto");
      await menu();
      expect((await agents()).map((row) => row.dataset.botAgent)).toEqual(["cursor"]);
    });

    it("begins on Claude and lists only Claude when only Claude is connected", async () => {
      await show();
      expect(label()).toBe("Model: Opus 5.5 High");
      await menu();
      expect((await agents()).map((row) => row.dataset.botAgent)).toEqual(["claude"]);
    });

    it("changes between them in the Agent row when both are connected", async () => {
      client.getBotOptions.mockResolvedValue({ agents: [...options.agents, cursorAgent] });
      connections.read.mockResolvedValue(connected("claude", "cursor"));
      await show();
      expect(label()).toBe("Model: Opus 5.5 High");
      await menu();
      const rows = await agents();
      expect(rows.map((row) => row.dataset.botAgent)).toEqual(["claude", "cursor"]);
      act(() => { rows[1]!.click(); });
      await settle();
      expect(label()).toBe("Model: Auto");
    });
  });

  describe("when the answer to Create doesn't come", () => {
    // Behaves like the service: one Bot per key, another body under a used key is refused.
    let bots: { id: string; name: string; avatar: unknown }[];
    let byKey: Map<string, { body: string; id: string }>;
    let faults: (Error | "answer lost" | null)[];
    const lost = () => new TypeError("Failed to fetch");
    const onCreated = vi.fn();
    const onOpenChange = vi.fn();
    const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const input = () => creatorOf().querySelector<HTMLInputElement>("[data-bots-creator-name]")!;
    const cancel = () => [...creatorOf().querySelectorAll("button")].find((el) => el.textContent === "Cancel")!;
    const rename = (name: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), name);
      input().dispatchEvent(new Event("input", { bubbles: true }));
    });
    const keys = () => client.createBot.mock.calls.map(([, , key]) => key as string);

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      bots = [];
      byKey = new Map();
      faults = [];
      onCreated.mockReset();
      onOpenChange.mockReset();
      client.listBots.mockReset().mockImplementation(async () => [...bots]);
      client.getBot.mockReset().mockImplementation(async (_org: string, id: string) => bots.find((bot) => bot.id === id));
      client.createBot.mockImplementation(async (_org: string, request: { name: string; avatar: unknown }, key: string) => {
        const fault = faults.shift() ?? null;
        if (fault instanceof Error) throw fault;
        const body = JSON.stringify(request);
        const used = byKey.get(key);
        if (used && used.body !== body) throw new ControlPlaneError(409, "idempotency_conflict", "This key was used for another request.");
        if (!used) {
          const bot = { ...request, id: `bot-${bots.length + 1}` };
          bots.push(bot);
          byKey.set(key, { body, id: bot.id });
        }
        if (fault === "answer lost") throw lost();
        return bots.find((bot) => bot.id === byKey.get(key)!.id);
      });
      botsListCache.setData(scopeKey(scope), []);
      updateBotsNav(scopeKey(scope), { creator: true });
    });
    afterEach(() => { vi.useRealTimers(); });

    const start = async () => {
      await show({ onCreated, onOpenChange } as never);
      rename("Scout");
      act(() => { create().click(); });
      await settle();
    };

    it("says it is checking, asks the same request again and ends with one Bot", async () => {
      faults = ["answer lost", lost()];
      await start();
      expect(hint()).toBe("Checking whether Scout was saved");
      expect(create().disabled).toBe(true);
      expect(cancel().disabled).toBe(true);
      expect(input().closest("[inert]")).not.toBeNull();
      act(() => { create().click(); });
      await wait(1_000);
      expect(hint()).toBe("Checking whether Scout was saved");
      await wait(2_000);
      expect(client.createBot).toHaveBeenCalledTimes(3);
      expect(new Set(keys()).size).toBe(1);
      expect(bots).toHaveLength(1);
      expect(onCreated).toHaveBeenCalledTimes(1);
      expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: "bot-1", name: "Scout" }));
    });

    it("asks again at once when the computer is back online", async () => {
      faults = [lost(), lost()];
      await start();
      await wait(1_000);
      expect(client.createBot).toHaveBeenCalledTimes(2);
      act(() => { window.dispatchEvent(new Event("online")); });
      await settle();
      expect(client.createBot).toHaveBeenCalledTimes(3);
      expect(bots).toHaveLength(1);
      expect(onCreated).toHaveBeenCalledTimes(1);
    });

    it("goes on checking when the service asks it to slow down", async () => {
      faults = ["answer lost", new ControlPlaneError(429, "rate_limited", "Slow down")];
      await start();
      await wait(1_000);
      expect(hint()).toBe("Checking whether Scout was saved");
      await wait(2_000);
      expect(onCreated).toHaveBeenCalledTimes(1);
      expect(bots).toHaveLength(1);
    });

    it("finds the Bot in the list when the model went away in between", async () => {
      faults = ["answer lost", new ControlPlaneError(409, "bot_model_unavailable", "That model isn’t available")];
      await start();
      await wait(1_000);
      expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: "bot-1" }));
    });

    it("says no only when no Bot was made, and then the owner can change it", async () => {
      faults = [lost(), new ControlPlaneError(409, "bot_model_unavailable", "That model isn’t available")];
      await start();
      await wait(1_000);
      expect(hint()).toBe("That model isn’t available");
      expect(create().disabled).toBe(false);
      expect(input().closest("[inert]")).toBeNull();
      expect(input().value).toBe("Scout");
      rename("Beacon");
      act(() => { create().click(); });
      await settle();
      expect(bots.map((bot) => bot.name)).toEqual(["Beacon"]);
      expect(new Set(keys()).size).toBe(2);
    });

    it("keeps the name when the service refuses at once, and asks nothing again", async () => {
      faults = [new ControlPlaneError(400, "invalid_bot", "")];
      await start();
      expect(hint()).toBe("Couldn’t create the Bot.");
      expect(input().value).toBe("Scout");
      await wait(60_000);
      expect(client.createBot).toHaveBeenCalledTimes(1);
    });

    it("sends nothing while the computer is offline", async () => {
      const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
      await start();
      expect(hint()).toBe("You’re offline");
      expect(client.createBot).not.toHaveBeenCalled();
      online.mockRestore();
      act(() => { create().click(); });
      await settle();
      expect(onCreated).toHaveBeenCalledTimes(1);
    });

    it("stops asking when New Bot closes, and lets the list say what is there", async () => {
      faults = ["answer lost"];
      await start();
      const closeButton = [...creatorOf().querySelectorAll("button")].find((el) => el.getAttribute("aria-label") === "Close")!;
      expect(closeButton.closest("[inert]")).toBeNull();
      act(() => { closeButton.click(); });
      expect(onOpenChange).toHaveBeenCalledWith(false);
      act(() => root.render(null));
      await wait(60_000);
      expect(client.createBot).toHaveBeenCalledTimes(1);
      expect(botsListCache.owesRead(scopeKey(scope))).toBe(true);
      expect(onCreated).not.toHaveBeenCalled();
    });

    it("goes on with the same request after a trip to Settings", async () => {
      faults = ["answer lost"];
      await start();
      act(() => root.render(null));
      await wait(60_000);
      expect(client.createBot).toHaveBeenCalledTimes(1);
      await show({ onCreated, onOpenChange } as never);
      expect(client.createBot).toHaveBeenCalledTimes(2);
      expect(new Set(keys()).size).toBe(1);
      expect(bots).toHaveLength(1);
      expect(onCreated).toHaveBeenCalledTimes(1);
    });
  });
});
