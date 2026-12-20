// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "33333333-3333-4333-8333-333333333333";
const client = vi.hoisted(() => ({ getBotOptions: vi.fn(), createBot: vi.fn() }));
const projects = vi.hoisted(() => ({ getCloudProjects: vi.fn() }));
vi.mock("../../../platform/cloud-bots", () => client);
vi.mock("../../../platform/cloud-github-levels", () => projects);

import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { BotCreator } from "../bot-creator";
import { clearBotsScope } from "../bots-data";

const scope = { userId: "user", organizationId: ORG };
const options = { agents: [{ id: "claude", defaultModel: "opus", models: [
  { id: "opus", label: "Claude Opus 5.5", effortLevels: ["low", "high"], defaultEffort: "high", supportsFast: false },
] }] };

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  clearBotsScope(scope);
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
      scope, open: true, onOpenChange: vi.fn(), onCreated,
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
      scope, open: true, onOpenChange: vi.fn(), onCreated: vi.fn(),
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
        scope, open: true, onOpenChange: vi.fn(), onCreated: vi.fn(),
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
      scope, open: true, onOpenChange: vi.fn(), onCreated: vi.fn(),
    }))));
    await settle();
    const creator = document.querySelector("[data-bots-creator]")!;
    expect(creator.querySelector("[data-bots-creator-hint]")!.textContent).toBe("No models are available to this organization");
    expect(creator.querySelector("[data-bots-create]")!.getAttribute("aria-disabled")).toBe("true");
    expect(creator.textContent).not.toContain("Choose a project");
  });
});
