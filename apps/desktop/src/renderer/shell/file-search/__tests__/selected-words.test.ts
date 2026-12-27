// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { offerTerminalSelection, selectedWords } from "../selected-words";

const add = <T extends HTMLElement>(html: string, parent: Element = document.body): T => {
  parent.insertAdjacentHTML("beforeend", html);
  return parent.lastElementChild as T;
};
const select = (node: Node) => {
  const range = document.createRange();
  range.selectNodeContents(node);
  document.getSelection()!.removeAllRanges();
  document.getSelection()!.addRange(range);
};

beforeEach(() => { vi.spyOn(document, "hasFocus").mockReturnValue(true); });
afterEach(() => {
  document.getSelection()!.removeAllRanges();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

it("takes a few words on one line", () => {
  select(add("<p> serializeSession\u200b </p>"));
  expect(selectedWords()).toBe("serializeSession");
  select(add("<p>two\nlines</p>"));
  expect(selectedWords()).toBeUndefined();
  select(add(`<p>${"x".repeat(201)}</p>`));
  expect(selectedWords()).toBeUndefined();
  document.getSelection()!.removeAllRanges();
  expect(selectedWords()).toBeUndefined();
});

it("takes what is selected in a field, and nothing from a password", () => {
  select(add("<p>elsewhere</p>"));
  const field = add<HTMLInputElement>('<input value="find this word">');
  field.focus();
  field.setSelectionRange(5, 9);
  expect(selectedWords()).toBe("this");
  field.setSelectionRange(3, 3);
  expect(selectedWords()).toBeUndefined();
  const secret = add<HTMLInputElement>('<input type="password" value="hunter2">');
  secret.focus();
  secret.setSelectionRange(0, 7);
  expect(selectedWords()).toBeUndefined();
});

it("takes everything typed where names are looked for", () => {
  const field = add<HTMLInputElement>('<input data-search-words="" value="cookie">');
  field.focus();
  field.setSelectionRange(6, 6);
  expect(selectedWords()).toBe("cookie");
});

it("asks the terminal that has the keyboard, and no other", () => {
  const [one, two] = [add('<div class="xterm"><textarea></textarea></div>'), add('<div class="xterm"><textarea></textarea></div>')];
  const stop = offerTerminalSelection(one, () => "npm ERR!");
  offerTerminalSelection(two, () => "other");
  one.querySelector("textarea")!.focus();
  expect(selectedWords()).toBe("npm ERR!");
  stop();
  expect(selectedWords()).toBeUndefined();
});

it("takes what is selected inside a drawn diff", () => {
  const diff = add("<diffs-container></diffs-container>");
  Object.assign(diff.attachShadow({ mode: "open" }), { getSelection: () => ({ toString: () => "handleCallback" }) });
  expect(selectedWords()).toBe("handleCallback");
});

it("takes nothing while a Browser page has the keyboard", () => {
  const text = add("<p>from before</p>"), page = add("<iframe></iframe>");
  page.focus();
  select(text);
  expect(document.activeElement).toBe(page);
  expect(selectedWords()).toBeUndefined();
  page.remove();
  expect(selectedWords()).toBe("from before");
  vi.mocked(document.hasFocus).mockReturnValue(false);
  expect(selectedWords()).toBeUndefined();
});
