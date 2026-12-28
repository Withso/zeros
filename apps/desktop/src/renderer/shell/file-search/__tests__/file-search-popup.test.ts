// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileSearchHit, FileSearchPage } from "@zeros/protocol/file-search";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const mocks = vi.hoisted(() => ({ search: vi.fn() }));
vi.mock("../../../platform/git", async (original) => ({ ...await original<object>(), searchWorkspaceText: mocks.search }));

const { FileSearchPopup } = await import("../file-search-popup");
const { addRecentSearch, clearRecentSearches, keepFileSearchView } = await import("../file-search-memory");
const { NO_OPTIONS } = await import("../file-search-model");

const FOLDER = "/repo";
const hit = (line: number, text: string, from = 0, to = 6): FileSearchHit => ({ line, column: from + 1, text, ranges: [[from, to]] });
const PAGE: FileSearchPage = {
  files: [
    { path: "docs/sign-in.md", hits: [hit(7, "cookie one"), hit(10, "cookie two")] },
    { path: "src/callback.ts", hits: [hit(17, "cookie three")] },
    { path: "src/session.ts", hits: [hit(4, "cookie four"), hit(5, "cookie five")] },
  ],
};

let root: Root, host: HTMLElement;
const onOpen = vi.fn();
const show = async (props: Partial<Parameters<typeof FileSearchPopup>[0]> = {}) => {
  await act(async () => root.render(createElement(FileSearchPopup, { folder: FOLDER, obstacle: null, onOpen, ...props })));
};
const field = () => host.querySelector<HTMLInputElement>("[role=combobox]")!;
/** Runs it, and then what it started without a pause. */
const run = async (change: () => void) => {
  await act(async () => change());
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
};
const change = (text: string) => run(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), text);
  field().dispatchEvent(new Event("input", { bubbles: true }));
});
const type = async (text: string) => {
  await change(text);
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
};
const press = async (key: string, init: KeyboardEventInit = {}, target: HTMLElement = field()) => {
  const event = new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true, ...init });
  await run(() => target.dispatchEvent(event));
  return event;
};
const option = (code: string, key: string) => press(key, { code, metaKey: true, altKey: true });
const button = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
const click = (element: Element) => run(() => element.dispatchEvent(new MouseEvent("click", { bubbles: true })));
const selected = () => host.querySelector("[aria-selected=true]");
const row = () => selected()?.getAttribute("data-row") ?? null;
const asked = () => mocks.search.mock.calls.map(([, search]) => search);
const said = () => host.querySelector("[role=status]")!.textContent;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  clearRecentSearches(FOLDER);
  keepFileSearchView(FOLDER, { text: "", options: NO_OPTIONS, folded: new Set(), selected: null, found: null });
  // Room for the list.
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(700);
  mocks.search.mockReset().mockResolvedValue(PAGE);
  onOpen.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("lists the lines, and Enter opens the selected one", async () => {
  await show();
  expect(document.activeElement).toBe(field());
  expect(host.textContent).toContain("Type a word to find every line that holds it.");
  await type("cookie");
  expect(said()).toBe("5 matches in 3 files");
  expect([...host.querySelectorAll("[data-row]")].map((entry) => entry.getAttribute("data-row"))).toEqual(
    ["docs/sign-in.md", "docs/sign-in.md:7", "docs/sign-in.md:10", "src/callback.ts", "src/callback.ts:17", "src/session.ts", "src/session.ts:4", "src/session.ts:5"]);
  expect([...host.querySelectorAll("mark")].map((mark) => mark.textContent)).toEqual(Array(5).fill("cookie"));
  await press("ArrowDown");
  await press("ArrowDown");
  expect(row()).toBe("src/callback.ts:17");
  expect(field().getAttribute("aria-activedescendant")).toBe(selected()!.id);
  await press("Enter");
  expect(onOpen.mock.calls).toEqual([["src/callback.ts", PAGE.files[1]!.hits[0]]]);
});

it("goes from file to file with ⌘, and leaves other chords to the field", async () => {
  await show();
  await type("cookie");
  await press("ArrowDown", { metaKey: true });
  expect(row()).toBe("src/callback.ts:17");
  await press("ArrowDown", { ctrlKey: true });
  await press("ArrowDown");
  expect(row()).toBe("src/session.ts:5");
  await press("ArrowUp", { metaKey: true });
  expect(row()).toBe("src/session.ts:4");
  expect((await press("ArrowUp", { shiftKey: true })).defaultPrevented).toBe(false);
  expect(row()).toBe("src/session.ts:4");
});

it("folds and unfolds files, and opens a folded one at its first line", async () => {
  await show();
  await type("cookie");
  await press("ArrowDown");
  await option("BracketLeft", "“");
  expect(row()).toBe("docs/sign-in.md");
  expect(selected()!.getAttribute("aria-expanded")).toBe("false");
  await option("BracketRight", "‘");
  expect(row()).toBe("docs/sign-in.md:7");
  await click(button("Fold all files"));
  expect(host.querySelectorAll("[data-row]")).toHaveLength(3);
  await press("ArrowDown");
  await press("ArrowDown");
  await press("Enter");
  expect(onOpen).toHaveBeenLastCalledWith("src/session.ts", PAGE.files[2]!.hits[0]);
  await click(button("Unfold all files"));
  expect(row()).toBe("src/session.ts:4");
  // A press on a file's name folds it, and the keyboard stays where it is.
  await click(host.querySelector('[data-row="docs/sign-in.md"]')!);
  expect(row()).toBe("src/session.ts:4");
  expect(host.querySelector('[data-row="docs/sign-in.md:7"]')).toBeNull();
});

it("turns the options on by mouse and by key, whatever letter Option makes", async () => {
  await show();
  await type("cookie");
  await option("KeyC", "ç");
  await option("KeyW", "∑");
  await click(button("Regular expression"));
  expect(asked().at(-1)).toMatchObject({ matchCase: true, wholeWord: true, regex: true });
  expect(["Match case", "Whole word", "Regular expression"].map((name) => button(name).getAttribute("aria-pressed"))).toEqual(["true", "true", "true"]);
  await option("KeyR", "®");
  expect(asked().at(-1)).toMatchObject({ regex: false });
  // Not with more keys held.
  await press("ç", { code: "KeyC", metaKey: true, altKey: true, shiftKey: true });
  expect(button("Match case").getAttribute("aria-pressed")).toBe("true");
});

it("searches at once on Enter instead of opening a line of the words before", async () => {
  await show();
  await type("cookie");
  await change("session");
  await press("Enter");
  expect(onOpen).not.toHaveBeenCalled();
  expect(asked().map(({ query }) => query)).toEqual(["cookie", "session"]);
  await press("Enter");
  expect(onOpen).toHaveBeenCalledOnce();
});

it("opens nothing on a held Return, which only looked for the words", async () => {
  await show();
  await change("cookie");
  await press("Enter");
  expect(row()).toBe("docs/sign-in.md:7");
  await press("Enter", { repeat: true });
  expect(onOpen).not.toHaveBeenCalled();
});

it("remembers the words a line was found with, not those typed since", async () => {
  await show();
  await type("cookie");
  mocks.search.mockReturnValue(new Promise(() => {}));
  await change("cookie nowhere");
  await click(host.querySelector('[data-row="src/callback.ts:17"]')!);
  expect(onOpen).toHaveBeenCalledOnce();
  await type("");
  expect([...host.querySelectorAll("[role=option]")].map(({ textContent }) => textContent)).toEqual(["cookie"]);
});

it("keeps the keyboard in the field wherever a click lands, and lets the field have its own", async () => {
  await show();
  await type("cookie");
  const down = (target: Element) => {
    const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    act(() => { target.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  expect([host.firstElementChild!, button("Match case"), button("Fold all files"), selected()!, host.querySelector("[role=status]")!].map(down)).toEqual(Array(5).fill(true));
  expect(down(field())).toBe(false);
});

it("scrolls to a row the arrow keys select, and never away from under the pointer", async () => {
  await show();
  await type("cookie");
  const list = host.querySelector<HTMLElement>("[role=tree]")!;
  vi.spyOn(list, "clientHeight", "get").mockReturnValue(60);
  const point = (id: string, clientY: number) => act(async () => {
    host.querySelector(`[data-row="${id}"]`)!.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientY }));
  });
  list.scrollTop = 100;
  await point("src/callback.ts:17", 5);
  expect([row(), list.scrollTop]).toEqual(["src/callback.ts:17", 100]);
  // A list that moved under a pointer at rest selects nothing.
  await point("docs/sign-in.md:10", 5);
  expect(row()).toBe("src/callback.ts:17");
  await press("ArrowUp");
  expect(row()).toBe("docs/sign-in.md:10");
  expect(list.scrollTop).toBe(54);
});

it("says what is wrong with a pattern, and opens nothing from before", async () => {
  await show();
  await type("cookie");
  await click(button("Regular expression"));
  await type("cookie(");
  expect(said()).toBe("This pattern isn’t finished: a ( is never closed.");
  expect(row()).toBeNull();
  expect(field().hasAttribute("aria-activedescendant")).toBe(false);
  await press("ArrowDown");
  await press("Enter");
  expect(onOpen).not.toHaveBeenCalled();
});

it("says that nothing was found, with the options that are on", async () => {
  mocks.search.mockResolvedValue({ files: [] });
  await show();
  await click(button("Match case"));
  await type("cokie");
  expect(said()).toBe("No matches for “cokie” with Match case on");
  expect(host.textContent).toContain("Files that Git ignores, that hold secrets or that are over 2 MB aren’t searched.");
});

it("says where it stopped", async () => {
  mocks.search.mockResolvedValue({ ...PAGE, limited: true });
  await show();
  await type("cookie");
  expect(said()).toBe("Stopped at 5 matches in 3 files");
  expect(host.textContent).toContain("The rest isn’t shown. Type more, or turn on Match case, to see fewer.");
});

it("offers to try again when the search breaks off", async () => {
  mocks.search.mockResolvedValueOnce({ files: PAGE.files.slice(0, 1), cursor: "1" }).mockRejectedValueOnce(new Error("socket closed"));
  await show();
  await type("cookie");
  expect(said()).toBe("The search stopped early. 2 matches in 1 file so far.");
  await click([...host.querySelectorAll("button")].find(({ textContent }) => textContent === "Try again")!);
  expect(said()).toBe("5 matches in 3 files");
});

describe("recent searches", () => {
  it("wait below an empty field, newest first, and bring their options back", async () => {
    addRecentSearch(FOLDER, { text: "COOKIE_DAYS", ...NO_OPTIONS, matchCase: true });
    addRecentSearch(FOLDER, { text: "handleCallback", ...NO_OPTIONS });
    await show();
    expect([...host.querySelectorAll("[role=option] .font-code")].map(({ textContent }) => textContent)).toEqual(["handleCallback", "COOKIE_DAYS"]);
    await press("ArrowDown");
    await press("ArrowDown");
    expect(field().getAttribute("aria-activedescendant")).toBe(selected()!.id);
    await press("Enter");
    expect(field().value).toBe("COOKIE_DAYS");
    expect(asked()).toEqual([expect.objectContaining({ query: "COOKIE_DAYS", matchCase: true })]);
  });

  it("are the searches a line was opened from", async () => {
    await show();
    await type("cookie");
    await type("");
    expect(host.querySelectorAll("[role=option]")).toHaveLength(0);
    await type("cookie");
    await press("Enter");
    await type("");
    expect([...host.querySelectorAll("[role=option]")].map(({ textContent }) => textContent)).toEqual(["cookie"]);
    await click([...host.querySelectorAll("button")].find(({ textContent }) => textContent === "Clear")!);
    expect(host.textContent).toContain("Type a word to find every line that holds it.");
  });
});

describe("opened again", () => {
  const reopen = async (props: Parameters<typeof show>[0] = {}) => {
    act(() => root.unmount());
    root = createRoot(host);
    await show(props);
  };

  it("stands where it was, with its words selected", async () => {
    await show();
    await type("cookie");
    await press("ArrowDown");
    await option("BracketLeft", "“");
    await press("ArrowDown");
    mocks.search.mockReturnValue(new Promise(() => {}));
    await reopen();
    expect([field().value, field().selectionStart, field().selectionEnd]).toEqual(["cookie", 0, 6]);
    expect([row(), host.querySelectorAll("[data-row]").length]).toEqual(["src/callback.ts:17", 6]);
  });

  it("starts with the selected words instead, as plain text", async () => {
    await show();
    await click(button("Regular expression"));
    await click(button("Match case"));
    await type("cookie");
    await press("ArrowDown");
    await reopen({ words: "a.b(c)" });
    await run(() => {});
    expect(field().value).toBe("a.b(c)");
    expect(asked().at(-1)).toMatchObject({ query: "a.b(c)", regex: false, matchCase: true });
    expect(row()).toBe("docs/sign-in.md:7");
  });
});

it("says why the files of this workspace can't be searched, and keeps the words", async () => {
  await show();
  await type("cookie");
  mocks.search.mockClear();
  // Also when it goes away while its results show.
  await show({ obstacle: { title: "This isn’t available in a cloud workspace yet.", detail: "⌘P still finds a file by its name." } });
  await type("cookie");
  await press("Enter");
  expect(host.textContent).toContain("This isn’t available in a cloud workspace yet.⌘P still finds a file by its name.");
  expect([field().value, mocks.search.mock.calls.length, onOpen.mock.calls.length]).toEqual(["cookie", 0, 0]);
});
