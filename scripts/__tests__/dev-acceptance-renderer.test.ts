// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import inspect from "../dev-acceptance/renderer-probe.cjs";

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "getClientRects")
    .mockReturnValue([new DOMRect(0, 0, 1, 1)] as unknown as DOMRectList);
});
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function connectMenu(trigger: HTMLElement, menu: HTMLElement) {
  menu.hidden = true;
  trigger.setAttribute("aria-expanded", "false");
  trigger.setAttribute("aria-controls", menu.id);
  trigger.addEventListener("keydown", event => {
    if (event.key !== "ArrowDown") return;
    trigger.setAttribute("aria-expanded", "true");
    menu.hidden = false;
  });
  menu.addEventListener("click", () => {
    trigger.setAttribute("aria-expanded", "false");
    menu.hidden = true;
  });
}

it("creates a parent session and opens that exact peer session from the collapsed breadcrumb menu", () => {
  document.body.innerHTML = `
    <nav data-session-switcher><button data-session-crumb="first" id="parent">First</button></nav>
    <div id="session-menu" role="menu">
      <div role="menuitem" data-session-row="peer">Peer session</div>
      <div role="menuitem" data-session-new-parent>New parent session</div>
    </div>
    <div data-agent-message><p>Marker</p></div>`;
  const crumb = document.querySelector<HTMLButtonElement>("#parent")!;
  const list = document.querySelector<HTMLDivElement>("#session-menu")!;
  connectMenu(crumb, list);
  list.querySelector("[data-session-new-parent]")!.addEventListener("click", () => { crumb.dataset.sessionCrumb = "new"; });
  list.querySelector("[data-session-row]")!.addEventListener("click", () => { crumb.dataset.sessionCrumb = "peer"; });

  expect(inspect("active-chat", null)).toBe("first");
  expect(inspect("new-chat", null)).toBe(false);
  expect(inspect("new-chat", null)).toBe(true);
  expect(inspect("active-chat", null)).toBe("new");
  expect(inspect("reply", { chatId: "peer", marker: "Marker" })).toBe(false);
  expect(inspect("open-chat", "peer")).toBe(false);
  expect(inspect("open-chat", "peer")).toBe(false);
  expect(inspect("open-chat", "peer")).toBe(true);
  expect(inspect("reply", { chatId: "peer", marker: "Marker" })).toBe(true);
});

it("requires a remote-backed Home workspace to test cross-device history", () => {
  document.body.innerHTML = `
    <button aria-label="Open Home" data-dashboard-workspace="local"></button>
    <button aria-label="Open Home" data-dashboard-workspace="cloud">
      <span role="img" aria-label="Cloud workspace"></span>
    </button>`;
  expect(inspect("open-workspace", "Home")).toBe("cloud");
  document.querySelector('[data-dashboard-workspace="cloud"]')!.remove();
  expect(inspect("open-workspace", "Home")).toBeNull();
});

it("confirms the exact cloud owner through the organization switcher before advancing", () => {
  document.body.innerHTML = `
    <button aria-label="Switch organization" id="owner">Personal</button>
    <div id="owners" role="menu">
      <div role="menuitem">Fixture</div>
      <div role="menuitem">Fixture Demo</div>
    </div>`;
  const trigger = document.querySelector<HTMLButtonElement>("#owner")!;
  const menu = document.querySelector<HTMLDivElement>("#owners")!;
  connectMenu(trigger, menu);
  menu.children[0]!.addEventListener("click", () => { trigger.textContent = "Fixture"; });

  expect(inspect("select-organization", "Fixture")).toBe(false);
  expect(inspect("select-organization", "Fixture")).toBe(false);
  expect(inspect("select-organization", "Fixture")).toBe(true);
});
