// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it } from "vitest";
import { designTextKeysHeld, holdDesignTextKeys } from "../design-text-keys";

const canvas = document.createElement("div");
canvas.tabIndex = 0;
let reached: string[] = [];
const listen = (event: KeyboardEvent) => { reached.push(event.key); };
const press = (keys: string[], init: KeyboardEventInit = {}) => {
  for (const key of keys) (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
};
/** A field as the canvas opens it. Escape takes it away and hands its words in. */
const field = (words: string[]) => {
  const editor = document.createElement("div");
  editor.setAttribute("data-design-inline-text-editor", "");
  editor.tabIndex = 0;
  editor.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    words.push(editor.textContent ?? "");
    canvas.focus();
    editor.remove();
  });
  canvas.append(editor);
  editor.focus();
  return editor;
};
const later = () => new Promise((resolve) => setTimeout(resolve, 5));

beforeEach(() => {
  reached = [];
  document.body.replaceChildren(canvas);
  canvas.replaceChildren();
  canvas.focus();
  document.execCommand = (command, _, text) => {
    document.activeElement!.textContent += command === "insertLineBreak" ? "\n" : text ?? "";
    return true;
  };
  window.addEventListener("keydown", listen);
});
afterEach(() => { window.removeEventListener("keydown", listen); });

it("gives the letters typed by then to the field, with their line breaks", async () => {
  let editor: HTMLElement | null = null;
  const held = holdDesignTextKeys(canvas, async () => { await later(); setTimeout(() => { editor = field([]); }, 5); return true; });
  press(["o", "n", "x", "Backspace", "e", "Enter", "ArrowLeft", "Delete", "b"]);
  await held;
  expect(editor!.textContent).toBe("one\nb");
  expect(reached).toEqual([]);
  expect(designTextKeysHeld()).toBe(false);
});

it("ends the typing with Escape, as the field would have", async () => {
  const words: string[] = [];
  const held = holdDesignTextKeys(canvas, async () => { await later(); field(words); return true; });
  press(["a", "Escape", "v"]);
  await held;
  expect(words).toEqual(["a"]);
  expect(reached).toEqual(["v", "Escape"]);
});

it("opens one field after the other", async () => {
  const words: string[] = [];
  const opening = async () => { await later(); field(words); return true; };
  const first = holdDesignTextKeys(canvas, opening);
  press(["a", "Escape"]);
  const second = holdDesignTextKeys(canvas, opening);
  press(["b"]);
  await first;
  press(["c", "Escape"]);
  await second;
  expect(words).toEqual(["a", "bc"]);
});

it("takes back what was typed with undo, and drops all of it when no field comes", async () => {
  let editor: HTMLElement | null = null;
  const held = holdDesignTextKeys(canvas, async () => { await later(); editor = field([]); return true; });
  press(["a"]);
  press(["z"], { metaKey: true });
  press(["b"]);
  await held;
  expect(editor!.textContent).toBe("b");
  const none = holdDesignTextKeys(canvas, async () => false);
  press(["Delete"]);
  await none;
  expect(reached).toEqual([]);
  press(["Delete"]);
  expect(reached).toEqual(["Delete"]);
});
