// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { holdDesignTextKeys } from "../design-text-keys";
import { guardDesignTyping } from "../design-typing-guard";

let now = 0;
let tool = "select";
let pressed: string[] = [];
let stop = () => {};
const canvas = document.createElement("div");
const field = document.createElement("div");
field.setAttribute("data-design-inline-text-editor", "");
field.tabIndex = 0;

const at = <E extends Event>(event: E): E => {
  Object.defineProperty(event, "timeStamp", { value: now });
  return event;
};
const press = (key: string, after = 100, init: KeyboardEventInit = {}) => {
  now += after;
  vi.advanceTimersByTime(after);
  const event = at(new KeyboardEvent("keydown", { key, shiftKey: /^[A-Z]$/.test(key), bubbles: true, cancelable: true, ...init }));
  canvas.dispatchEvent(event);
  return event;
};
const type = (word: string) => { for (const [index, key] of [...word].entries()) press(key, index ? 100 : 1_500); };
const click = (target: Element) => {
  now += 50;
  target.dispatchEvent(at(new MouseEvent("pointerdown", { bubbles: true })));
};
/** What the canvas does with a key that reaches it. */
const listen = (event: KeyboardEvent) => {
  pressed.push(event.key);
  if ("vhtfar".includes(event.key)) tool = event.key;
};

beforeEach(() => {
  vi.useFakeTimers();
  tool = "select";
  pressed = [];
  document.body.replaceChildren(canvas, field);
  window.addEventListener("keydown", listen);
  stop = guardDesignTyping({
    owns: ({ target }) => target === canvas,
    command: ({ key }) => key === "v" ? "back" : "AH".includes(key) ? "saves" : "htfarslS!]".includes(key) ? "changes" : null,
    remember: () => { const before = tool; return () => { tool = before; }; },
  });
});
afterEach(() => {
  stop();
  window.removeEventListener("keydown", listen);
  vi.useRealTimers();
});

describe("words typed without an open text", () => {
  it.each(["after ", "hello", "start", "far ", "have", "that ", "IT", "THAT"])("takes back what the first letters of %s did and drops the rest", (word) => {
    type(word);
    expect(tool).toBe("select");
    expect(pressed.length).toBeLessThan(word.length);
    expect(pressed.join("")).not.toMatch(/[AH ]/);
  });
  it("keeps Backspace, Enter, the space and capitals of a sentence from the layer", () => {
    type("he");
    pressed = [];
    for (const key of ["l", "l", "o", " ", "A", "Backspace", "Delete", "Enter", "f"]) press(key);
    expect(pressed).toEqual([]);
    type("fat");
    press("Backspace");
    expect(tool).toBe("select");
    expect(pressed).not.toContain("Backspace");
  });
  it("ends with a rest, a press or a chord", () => {
    type("hel");
    press("f", 1_100);
    expect(tool).toBe("f");
    type("hel");
    click(canvas);
    press("r");
    expect(tool).toBe("r");
    type("hel");
    press("z", 100, { metaKey: true });
    press("Backspace");
    expect(pressed.slice(-2)).toEqual(["z", "Backspace"]);
  });
});

describe("shortcuts", () => {
  it("act at once, one after the other too", () => {
    press("r", 1_000);
    expect(tool).toBe("r");
    press("v", 400);
    expect(tool).toBe("v");
    press("s", 1_000);
    press("l", 120);
    expect(pressed).toEqual(["r", "v", "s", "l"]);
  });
  it("go from tool to tool with a V between them, however quickly", () => {
    for (const key of ["f", "v", "t", "v", "f", "v", "r"]) press(key, 60);
    expect(tool).toBe("r");
    expect(pressed).toHaveLength(7);
  });
  it("open and close cards one after the other", () => {
    for (const key of ["S", "s", "l", "s"]) press(key, 90);
    expect(pressed).toEqual(["S", "s", "l", "s"]);
  });
  it("may be followed by Enter, Delete or the space at once", () => {
    press("v", 1_000);
    for (const key of ["Delete", "h", "Enter", "r", " "]) press(key, 80);
    expect(pressed).toEqual(["v", "Delete", "h", "Enter", "r", " "]);
  });
  it("may be followed at once by a key that zooms or brings to the front", () => {
    press("r", 1_500);
    for (const key of ["v", "!", "]"]) press(key);
    expect(pressed).toEqual(["r", "v", "!", "]"]);
    expect(tool).toBe("v");
    type("hello!");
    expect(pressed).not.toContain("l");
    expect(pressed.filter((key) => key === "!")).toHaveLength(1);
  });
  it("count one letter pressed again and again as no word, and leave other keys alone", () => {
    press("s", 1_000);
    for (let i = 0; i < 4; i++) press("s");
    for (const key of ["+", "+", "+", "Backspace", "ArrowLeft", "ArrowLeft"]) press(key, 400);
    expect(pressed).toHaveLength(11);
  });
});

describe("a capital after a text was left", () => {
  const leave = () => { field.focus(); click(canvas); };
  it("begins a word and changes nothing", () => {
    leave();
    for (const key of "After") press(key);
    vi.advanceTimersByTime(1_000);
    expect(pressed).toEqual([]);
  });
  it("is a command when it stays alone, also when a press follows", () => {
    leave();
    press("A");
    expect(pressed).toEqual([]);
    vi.advanceTimersByTime(300);
    expect(pressed).toEqual(["A"]);
    leave();
    press("A");
    click(canvas);
    expect(pressed).toEqual(["A", "A"]);
    vi.advanceTimersByTime(1_000);
    expect(pressed).toHaveLength(2);
  });
  it("acts at once at any other time", () => {
    press("A");
    expect(pressed).toEqual(["A"]);
    leave();
    press("A", 6_000);
    expect(pressed).toEqual(["A", "A"]);
  });
});

it("leaves the letters of a text that is opening to that text", async () => {
  let open = (_: boolean) => {};
  const opening = new Promise<boolean>((resolve) => { open = resolve; });
  const holding = holdDesignTextKeys(canvas, () => opening);
  type("hel");
  expect(pressed).toEqual([]);
  open(false);
  await holding;
  press("f", 100);
  expect(tool).toBe("f");
});
