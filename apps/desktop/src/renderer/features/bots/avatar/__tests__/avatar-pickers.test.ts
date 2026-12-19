// @vitest-environment jsdom
// The shape gallery, colour row and Customize tabs, in jsdom without a 2D
// canvas: portraits stay empty sized boxes and nothing throws.
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ACCENT_COLORS, AVATAR_COLORS, AvatarColorRow, AvatarCustomize, AvatarShapeGrid, AVATAR_SHAPE_ORDER, BotAvatar, GLOW_COLORS, normalizeAvatar, type BotAvatarConfig } from "..";
import { shuffledShapes } from "../avatar-choices";

let host: HTMLDivElement;
let root: Root;
const render = (element: ReturnType<typeof createElement>) => act(async () => root.render(element));
const radios = (scope: ParentNode = host) => [...scope.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
const key = (target: Element, name: string) =>
  act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
    document.activeElement?.dispatchEvent(new KeyboardEvent("keyup", { key: name, bubbles: true }));
  });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function Controlled({ start, seed, onChange }: { start: BotAvatarConfig; seed?: number; onChange(next: BotAvatarConfig): void }) {
  return createElement(AvatarShapeGrid, { value: start, seed, onChange });
}

describe("BotAvatar without a 2D canvas", () => {
  it("renders an empty sized box", async () => {
    await render(createElement(BotAvatar, { avatar: normalizeAvatar({ type: "cog" }), size: 40, motion: "working" }));
    const canvas = host.querySelector("canvas")!;
    expect(canvas.style.width).toBe("40px");
    expect(canvas.style.height).toBe("40px");
  });
});

describe("AvatarShapeGrid", () => {
  it("offers all 37 shapes as one radio group with the current one checked", async () => {
    const value = normalizeAvatar({ type: "cog" });
    await render(createElement(Controlled, { start: value, onChange: () => {} }));
    const group = host.querySelector('[role="radiogroup"]')!;
    expect(group.getAttribute("aria-label")).toBe("Shape");
    // Six columns at every width; the portraits shrink instead.
    expect(group.classList.contains("grid-cols-6")).toBe(true);
    expect(radios()).toHaveLength(37);
    const checked = radios().filter((radio) => radio.getAttribute("aria-checked") === "true");
    expect(checked.map((radio) => radio.dataset.value)).toEqual(["cog"]);
    // One tab stop: the group, which hands focus to the checked shape.
    expect(radios().every((radio) => radio.tabIndex === -1)).toBe(true);
    expect(host.querySelectorAll('canvas[aria-hidden="true"]')).toHaveLength(37);
  });

  it("moves along rows and between rows with the arrow keys", async () => {
    const picks: BotAvatarConfig[] = [];
    const value = normalizeAvatar({ type: AVATAR_SHAPE_ORDER[0], color: AVATAR_COLORS[4] });
    await render(createElement(Controlled, { start: value, onChange: (next) => picks.push(next) }));
    const first = radios()[0]!;
    first.focus();
    await key(first, "ArrowRight");
    expect(picks.at(-1)!.type).toBe(AVATAR_SHAPE_ORDER[1]);
    expect(document.activeElement).toBe(radios()[1]);
    await key(first, "ArrowDown");
    expect(picks.at(-1)!.type).toBe(AVATAR_SHAPE_ORDER[6]);
    expect(document.activeElement).toBe(radios()[6]);
    await key(first, "End");
    expect(picks.at(-1)!.type).toBe(AVATAR_SHAPE_ORDER[36]);
    const count = picks.length;
    radios()[3]!.focus();
    await key(radios()[3]!, "ArrowUp");
    expect(document.activeElement).toBe(radios()[3]);
    expect(picks).toHaveLength(count);
    // Every pick keeps the colour and stays schema-shaped.
    for (const pick of picks) expect(pick.color).toBe(AVATAR_COLORS[4]);
  });

  it("a seed shuffles deterministically and keeps the current avatar as its tile", async () => {
    expect(shuffledShapes(5)).toEqual(shuffledShapes(5));
    expect(shuffledShapes(5).map((t) => t.type)).not.toEqual(shuffledShapes(6).map((t) => t.type));
    expect(new Set(shuffledShapes(5).map((t) => t.type)).size).toBe(37);
    const value = normalizeAvatar({ type: "ghost", color: AVATAR_COLORS[11] });
    const picks: BotAvatarConfig[] = [];
    await render(createElement(Controlled, { start: value, seed: 5, onChange: (next) => picks.push(next) }));
    const order = radios().map((radio) => radio.dataset.value);
    expect(order).toEqual(shuffledShapes(5).map((t) => t.type));
    expect(radios().find((radio) => radio.dataset.value === "ghost")!.getAttribute("aria-checked")).toBe("true");
    const other = radios().find((radio) => radio.dataset.value !== "ghost")!;
    await act(async () => other.click());
    const tile = shuffledShapes(5).find((t) => t.type === other.dataset.value)!;
    expect(picks.at(-1)).toMatchObject({ type: tile.type, color: tile.color });
  });
});

describe("AvatarShapeGrid per-shape edits", () => {
  // The owner's selection lives outside the grid, as in New Bot; every pick and edit flows through it.
  let current: BotAvatarConfig;
  let edit: (next: BotAvatarConfig) => void;
  function Owner({ start }: { start: BotAvatarConfig }) {
    const [value, setValue] = useState(start);
    current = value;
    edit = (next) => act(() => setValue(next));
    return createElement(AvatarShapeGrid, { value, seed: 3, onChange: setValue });
  }
  const pick = (type: string) => act(async () => { host.querySelector<HTMLButtonElement>(`[role="radio"][data-value="${type}"]`)!.click(); });

  it("an edit to the selected shape stays on that shape; others keep their own look", async () => {
    await render(createElement(Owner, { start: normalizeAvatar({ type: "ghost", color: AVATAR_COLORS[2] }) }));
    const ghost = normalizeAvatar({ type: "ghost", color: AVATAR_COLORS[2], shading: "crisp", eyeShape: "sparkle", hat: "crown" });
    edit(ghost);
    const tile = shuffledShapes(3).find((entry) => entry.type === "clover")!;
    await pick("clover");
    expect(current).toEqual(normalizeAvatar({ type: "clover", color: tile.color }));
    // A cog is untouched by plush edits, too.
    const cog = shuffledShapes(3).find((entry) => entry.type === "cog")!;
    await pick("cog");
    expect(current).toEqual(normalizeAvatar({ type: "cog", color: cog.color }));
  });

  it("keeps each shape's edits when switching back and forth", async () => {
    await render(createElement(Owner, { start: normalizeAvatar({ type: "ghost", color: AVATAR_COLORS[2] }) }));
    const ghost = normalizeAvatar({ type: "ghost", color: AVATAR_COLORS[5], shading: "crisp", glasses: "round" });
    edit(ghost);
    await pick("cog");
    const cog = normalizeAvatar({ type: "cog", color: AVATAR_COLORS[9], shading: "flat", glowColor: GLOW_COLORS[2] });
    edit(cog);
    await pick("ghost");
    expect(current).toEqual(ghost);
    await pick("cog");
    expect(current).toEqual(cog);
  });
});

describe("AvatarColorRow", () => {
  it("offers the twelve body colours as radios", async () => {
    const changes: BotAvatarConfig[] = [];
    const value = normalizeAvatar({ type: "star" });
    await render(createElement(AvatarColorRow, { value, onChange: (next) => changes.push(next) }));
    expect(radios()).toHaveLength(12);
    expect(radios()[0]!.getAttribute("aria-label")).toBe("Blue");
    // One row that never wraps; the dots shrink with the column.
    expect(host.querySelector('[role="radiogroup"]')!.classList.contains("flex-nowrap")).toBe(true);
    await act(async () => radios()[6]!.click());
    expect(changes.at(-1)).toEqual({ ...value, color: AVATAR_COLORS[6] });
  });
});

describe("AvatarCustomize", () => {
  const tabNames = () => [...host.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent);
  const openTab = (name: string) => act(async () => {
    const tab = [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) => t.textContent === name)!;
    tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  });

  it("gives plush avatars Colour, Eyes, Extras, Glasses and Texture", async () => {
    let value = normalizeAvatar({ type: "flower" });
    const onChange = (next: BotAvatarConfig) => { value = next; };
    await render(createElement(AvatarCustomize, { value, onChange }));
    expect(tabNames()).toEqual(["Colour", "Eyes", "Extras", "Glasses", "Texture"]);
    expect(radios()).toHaveLength(12);
    await openTab("Eyes");
    expect(host.textContent).toContain("Cheeks");
    expect(radios().map((radio) => radio.getAttribute("aria-label"))).toEqual(["Cute eyes", "Sparkle eyes", "Pill eyes", "Round eyes", "Blush", "Plain cheeks"]);
    await openTab("Extras");
    // The extra colour row waits for an extra.
    const accents = radios().filter((radio) => radio.dataset.slot === "avatar-swatch");
    expect(accents).toHaveLength(12);
    expect(accents.every((radio) => radio.disabled)).toBe(true);
    await act(async () => radios().find((radio) => radio.dataset.value === "beanie")!.click());
    expect(value).toMatchObject({ hat: "beanie", accessory: ACCENT_COLORS[8] });
    await openTab("Texture");
    expect(radios().map((radio) => radio.getAttribute("aria-label"))).toEqual(["Plush", "Plastic", "Crisp", "Smooth", "Flat"]);
  });

  it("gives cogs Colour, Display and Texture only", async () => {
    const changes: BotAvatarConfig[] = [];
    const value = normalizeAvatar({ type: "cog" });
    await render(createElement(AvatarCustomize, { value, onChange: (next) => changes.push(next) }));
    expect(tabNames()).toEqual(["Colour", "Display", "Texture"]);
    await openTab("Display");
    expect(radios().map((radio) => radio.getAttribute("aria-label"))).toEqual(["Ice display", "Mint display", "Amber display", "Rose display", "White display"]);
    await act(async () => radios()[1]!.click());
    expect(changes.at(-1)).toEqual({ ...value, glowColor: GLOW_COLORS[1] });
  });

  it("returns to Colour when the shape changes kind on another tab", async () => {
    await render(createElement(AvatarCustomize, { value: normalizeAvatar({ type: "cat" }), onChange: () => {} }));
    await openTab("Glasses");
    await render(createElement(AvatarCustomize, { value: normalizeAvatar({ type: "cog" }), onChange: () => {} }));
    expect(host.querySelector('[role="tab"][aria-selected="true"]')!.textContent).toBe("Colour");
  });

  it("Escape calls onDone", async () => {
    const onDone = vi.fn();
    await render(createElement(AvatarCustomize, { value: normalizeAvatar({ type: "cat" }), onChange: () => {}, onDone }));
    await key(radios()[0]!, "Escape");
    expect(onDone).toHaveBeenCalledTimes(1);
  });
});
