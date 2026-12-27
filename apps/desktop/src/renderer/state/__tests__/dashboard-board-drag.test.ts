// @vitest-environment jsdom
import { act, createElement, type PointerEvent as ReactPointerEvent } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { DashboardBoard, useBoardPickUp } from "../../features/dashboard/dashboard-board";
import { dashboardLanding, dashboardRowsWithChanges, filterDashboardRows, type DashboardRow } from "../../features/dashboard/dashboard-model";
import type { Workspace, WorkspaceStatus } from "../../platform/git";
import { LIFECYCLE_STATUSES } from "../../shared/lib/workspace-status";
import { edgePull } from "../../shared/ui/pointer-drag";

const row = (id: string, status: WorkspaceStatus) => ({ workspace: { id, status } as Workspace, title: id, branch: id, repoName: "web" }) as DashboardRow;
const open = vi.fn(), move = vi.fn(), menu = vi.fn();
/** 100px columns 16px apart in a 700px board, 20px cards; the board is scrolled by its own scrollLeft. */
const rect = (left: number, top: number, width: number, height: number) => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top }) as DOMRect;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(HTMLElement.prototype, { setPointerCapture() {}, releasePointerCapture() {}, hasPointerCapture: () => false });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.dataset.dashboardView) return rect(0, 100, 700, 400);
    const column = this.closest<HTMLElement>("[data-dashboard-column]"), board = this.closest<HTMLElement>("[data-dashboard-view]");
    if (!column || !board) return rect(0, 0, 0, 0);
    const left = [...board.querySelectorAll("[data-dashboard-column]")].indexOf(column) * 116 - board.scrollLeft;
    return this === column ? rect(left, 100, 100, 400) : this.dataset.card ? rect(left, 120, 100, 20) : rect(left, 120, 100, 380);
  });
  onTestFinished(() => { vi.restoreAllMocks(); });
});

function Card({ row }: { row: DashboardRow }) {
  const pickUp = useBoardPickUp();
  return createElement("div", {
    "data-card": row.workspace.id, onClick: () => open(row.title), onContextMenu: menu, onPointerDown: (event: ReactPointerEvent<HTMLElement>) => pickUp?.(row, event),
  }, row.title, createElement("button", { "data-action": row.workspace.id }, "Archive"));
}

function show(first: readonly DashboardRow[]) {
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  let mounted = true;
  const unmount = () => { if (mounted) act(() => root.unmount()); mounted = false; };
  onTestFinished(() => { unmount(); host.remove(); });
  const render = (rows: readonly DashboardRow[], active = true) => act(() => root.render(createElement(DashboardBoard, {
    active, landing: (id, status) => dashboardLanding(rows, id, status, "name"), onMove: (moved, status) => move(moved.workspace.id, status),
    columns: LIFECYCLE_STATUSES.map(status => {
      const items = rows.filter(({ workspace }) => workspace.status === status.value);
      return { status, rows: items, cards: items.map(item => createElement(Card, { key: item.workspace.id, row: item })), pending: [] };
    }),
  })));
  render(first);
  const column = (status: string) => host.querySelector<HTMLElement>(`[data-dashboard-column="${status}"]`)!;
  return {
    render, unmount, column,
    card: (id: string) => host.querySelector<HTMLElement>(`[data-card="${id}"]`)!,
    counts: () => LIFECYCLE_STATUSES.map(status => column(status.value).firstElementChild!.lastElementChild!.textContent).join(" "),
    lifted: () => document.querySelector<HTMLElement>("[data-dashboard-lifted]"),
    slot: () => host.querySelector<HTMLElement>("[data-dashboard-slot]"),
  };
}

function pointer(type: string, x: number, y: number, more: { pointerType?: string } & MouseEventInit = {}) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, ...more });
  Object.defineProperties(event, { pointerId: { value: 1 }, pointerType: { value: more.pointerType ?? "mouse" } });
  return event;
}
const fire = (target: EventTarget, type: string, x = 0, y = 0, more = {}) => act(async () => {
  target.dispatchEvent(pointer(type, x, y, more));
  // Moves are taken once per frame.
  if (type === "pointermove") await new Promise(done => requestAnimationFrame(done));
});
/** Lets go as a browser does: the click follows in the same task, on the card that captured the pointer. */
const release = (card: HTMLElement, x: number, y: number) => act(async () => {
  window.dispatchEvent(pointer("pointerup", x, y));
  card.dispatchEvent(pointer("click", x, y, { detail: 1 }));
  await new Promise(done => setTimeout(done, 1));
});
const IN_REVIEW = 116 * 2 + 50, IN_PROGRESS = 116 + 50, CANCELLED = 116 * 4 + 50;
const rows = [row("a", "in-review"), row("b", "in-progress"), row("c", "in-review"), row("d", "in-progress")];

describe("dragging a card on Home's board", () => {
  it("lifts after a few pixels, shows where the sort will put it, and moves on the drop", async () => {
    const board = show(rows), card = board.card("b");
    await fire(card, "pointerdown", IN_PROGRESS, 130);
    await fire(window, "pointermove", IN_PROGRESS + 2, 131);
    expect(board.lifted()).toBeNull();
    await fire(window, "pointermove", IN_PROGRESS + 9, 130);
    expect(board.lifted()!.style.transform).toBe("translate(125px, 120px)");
    expect([card.dataset.dragging, board.slot()]).toEqual(["", null]);
    await fire(window, "pointermove", IN_REVIEW, 300);
    // By the sort: under a, above c. Nothing is counted there before the drop.
    expect([...board.slot()!.parentElement!.children].map(child => (child as HTMLElement).dataset.card ?? "slot")).toEqual(["a", "slot", "c"]);
    expect([board.slot()!.style.height, board.counts()]).toEqual(["20px", "0 2 2 0 0"]);
    await release(card, IN_REVIEW, 300);
    expect(move.mock.calls).toEqual([["b", "in-review"]]);
    expect([board.lifted(), board.slot(), card.dataset.dragging, open.mock.calls]).toEqual([null, null, undefined, []]);
    // The next click is a click again.
    await fire(card, "click", 0, 0, { detail: 1 });
    expect(open).toHaveBeenCalledExactlyOnceWith("b");
  });

  it("drops on an empty column, anywhere in its height", async () => {
    const board = show(rows);
    await fire(board.card("b"), "pointerdown", IN_PROGRESS, 130);
    await fire(window, "pointermove", CANCELLED, 480);
    expect(board.column("cancelled").contains(board.slot())).toBe(true);
    await release(board.card("b"), CANCELLED, 480);
    expect(move.mock.calls).toEqual([["b", "cancelled"]]);
  });

  it("leaves a click, the other button, a finger, and the card's own buttons alone", async () => {
    const board = show(rows), card = board.card("b");
    await fire(card, "pointerdown", IN_PROGRESS, 130);
    await release(card, IN_PROGRESS + 1, 130);
    expect(open).toHaveBeenCalledOnce();
    for (const [target, more] of [[card, { button: 2 }], [card, { ctrlKey: true }], [card, { pointerType: "touch" }], [card.querySelector("button")!, {}]] as const) {
      await fire(target, "pointerdown", IN_PROGRESS, 130, more);
      await fire(window, "pointermove", IN_REVIEW, 300);
      expect(board.lifted()).toBeNull();
      await fire(window, "pointerup", IN_REVIEW, 300);
    }
    await fire(card, "contextmenu");
    expect([menu.mock.calls.length, move.mock.calls]).toEqual([1, []]);
  });

  it.each([
    ["Esc", () => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); })],
    ["a cancelled pointer", () => fire(window, "pointercancel")],
    ["a pointer taken from the card", () => fire(document.querySelector("[data-card=b]")!, "lostpointercapture")],
    ["another window", () => act(async () => { window.dispatchEvent(new Event("blur")); })],
  ])("%s puts the card back, and letting go afterwards opens nothing", async (_, stop) => {
    const board = show(rows), card = board.card("b");
    await fire(card, "pointerdown", IN_PROGRESS, 130);
    await fire(window, "pointermove", IN_REVIEW, 300);
    await stop();
    expect([board.lifted(), board.slot(), card.dataset.dragging]).toEqual([null, null, undefined]);
    // Enter on another card clicks it, even when the release never comes.
    await fire(board.card("d"), "click", 0, 0, { detail: 0 });
    expect(open.mock.calls).toEqual([["d"]]);
    open.mockClear();
    await fire(window, "pointermove", IN_PROGRESS, 130);
    await release(card, IN_PROGRESS, 130);
    expect([move.mock.calls, open.mock.calls]).toEqual([[], []]);
  });

  it("leaves a long column where it is while the card waits near its end", async () => {
    const board = show(rows), card = board.card("b"), list = board.card("a").parentElement!;
    await fire(card, "pointerdown", IN_PROGRESS, 130);
    for (let frame = 0; frame < 4; frame++) await fire(window, "pointermove", IN_REVIEW, 495);
    expect([board.slot()?.parentElement, list.scrollTop]).toEqual([list, 0]);
    await release(card, IN_REVIEW, 495);
    expect(move.mock.calls).toEqual([["b", "in-review"]]);
  });

  it("does nothing outside the board and on its own column", async () => {
    const board = show(rows), card = board.card("b");
    for (const [x, y] of [[IN_REVIEW, 50], [IN_PROGRESS, 400]] as const) {
      await fire(card, "pointerdown", IN_PROGRESS, 130);
      await fire(window, "pointermove", IN_REVIEW, 300);
      await fire(window, "pointermove", x, y);
      expect([board.lifted() !== null, board.slot()]).toEqual([true, null]);
      await release(card, x, y);
    }
    expect([move.mock.calls, open.mock.calls]).toEqual([[], []]);
  });

  it("keeps the card's menu shut while the card is in the air", async () => {
    const board = show(rows), card = board.card("b");
    await fire(card, "pointerdown", IN_PROGRESS, 130);
    await fire(window, "pointermove", IN_REVIEW, 300);
    await fire(card, "contextmenu");
    expect(menu).not.toHaveBeenCalled();
    await release(card, IN_REVIEW, 300);
    await fire(card, "contextmenu");
    expect(menu).toHaveBeenCalledOnce();
  });

  it("lets go of a card that leaves its place, and when Home goes", async () => {
    const board = show(rows), lift = async () => {
      await fire(board.card("b"), "pointerdown", IN_PROGRESS, 130);
      await fire(window, "pointermove", CANCELLED, 300);
      expect(board.lifted()).not.toBeNull();
    };
    await lift();
    // A list that says the same again doesn't.
    board.render([...rows]);
    expect(board.lifted()).not.toBeNull();
    board.render(rows.map(entry => entry.title === "b" ? row("b", "done") : entry));
    expect([board.lifted(), board.slot()]).toEqual([null, null]);
    await fire(window, "pointerup", CANCELLED, 300);
    board.render(rows);
    await lift();
    board.render(rows, false);
    expect(board.lifted()).toBeNull();
    board.render(rows);
    await lift();
    board.unmount();
    expect(document.querySelector("[data-dashboard-lifted]")).toBeNull();
    await fire(window, "pointerup", CANCELLED, 300);
    expect(move).not.toHaveBeenCalled();
  });
});

it("pulls harder the closer the pointer is to an edge, and not in between", () => {
  expect([edgePull(500, 0, 1000), edgePull(24, 0, 1000), edgePull(-5, 0, 1000), edgePull(976, 0, 1000), edgePull(1200, 0, 1000)]).toEqual([0, -0.5, -1, 0.5, 1]);
  // A short list keeps a middle to rest on.
  expect(edgePull(50, 0, 100)).toBe(0);
});

describe("a card's place in its new column", () => {
  const aged = (id: string, status: WorkspaceStatus, lastActiveAt: number, more: Partial<DashboardRow> = {}) =>
    ({ ...row(id, status), repoName: "web", lastActiveAt, ...more }) as DashboardRow;
  const NOW = Date.now(), list = [aged("a", "in-review", NOW - 1000), aged("b", "in-progress", NOW - 5000), aged("c", "in-review", NOW - 9000)];

  it("is the sort's: a change of status is the last activity here, and changes nothing about a name", () => {
    expect((["activity", "name", "repository", "newest"] as const).map(sort => dashboardLanding(list, "b", "in-review", sort))).toEqual([0, 1, 1, 1]);
    expect(dashboardLanding(list, "b", "done", "activity")).toBe(0);
    // Another computer keeps its own time of the last work there.
    const there = list.map(entry => ({ ...entry, machine: { name: "studio", connected: true } }));
    expect(dashboardLanding(there, "b", "in-review", "activity")).toBe(1);
  });

  it("is the same while the status is being saved", () => {
    expect(dashboardRowsWithChanges(list, new Map())).toBe(list);
    const changed = dashboardRowsWithChanges(list, new Map([["b", { status: "in-review", at: NOW }], ["gone", { status: "done", at: NOW }]]));
    expect(changed.map(({ workspace, lastActiveAt }) => [workspace.status, lastActiveAt])).toEqual([["in-review", NOW - 1000], ["in-review", NOW], ["in-review", NOW - 9000]]);
    expect(filterDashboardRows(changed, null, "", "activity").map(entry => entry.title)).toEqual(["b", "a", "c"]);
    expect([changed[0] === list[0], list[1]!.workspace.status]).toEqual([true, "in-progress"]);
  });
});
