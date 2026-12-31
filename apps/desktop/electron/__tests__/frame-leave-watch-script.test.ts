// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { frameLeaveWatchScript } from "../browser/frame-leave-asks";

const wait = () => new Promise((resolve) => setTimeout(resolve, 20));
const run = (token = "zeros-again-1") =>
  // The page's own main world: whatever this leaves behind, the page can read.
  (0, eval)(frameLeaveWatchScript(token)) as Promise<unknown>;

let navigation: EventTarget;
let hold = true;
const onPageUnload = (event: Event) => {
  if (hold) event.preventDefault();
};
const askToLeave = () =>
  window.dispatchEvent(
    // Chromium's own event: its returnValue is text, empty until a page sets it.
    Object.defineProperty(new Event("beforeunload", { cancelable: true }), "returnValue", { value: "" }),
  );
function navigate(detail: Record<string, unknown>) {
  navigation.dispatchEvent(Object.assign(new Event("navigate"), detail));
  askToLeave();
}

beforeEach(() => {
  hold = true;
  navigation = new EventTarget();
  Object.assign(window, { navigation });
  Object.defineProperty(navigator, "userActivation", { configurable: true, value: { isActive: true } });
  window.addEventListener("beforeunload", onPageUnload);
});
afterEach(() => {
  window.removeEventListener("beforeunload", onPageUnload);
  document.documentElement.querySelectorAll("form").forEach((form) => form.remove());
  vi.restoreAllMocks();
});

describe("the page listener", () => {
  it("says where the person was going when the page held them back", async () => {
    const report = run();
    navigate({ destination: { url: "https://a.example/next" }, navigationType: "push", formData: null });
    expect(await report).toEqual({ kind: "link", url: "https://a.example/next", active: true });
  });

  it("counts the press that a page of its own used up when it started to go, and not a move the page made alone", async () => {
    Object.defineProperty(navigator, "userActivation", { configurable: true, value: { isActive: false } });
    const pressed = run();
    navigate({ destination: { url: "https://a.example/next" }, navigationType: "push", formData: null, userInitiated: true });
    expect(await pressed).toMatchObject({ kind: "link", active: true });
    const alone = run();
    navigate({ destination: { url: "https://a.example/next" }, navigationType: "push", formData: null, userInitiated: false });
    expect(await alone).toMatchObject({ kind: "link", active: false });
  });

  it("tells a reload and a history step apart, and keeps an older address out of them", async () => {
    const reload = run();
    navigate({ destination: { url: "https://a.example/here" }, navigationType: "reload", formData: null });
    expect(await reload).toMatchObject({ kind: "reload" });

    const back = run();
    navigation.dispatchEvent(
      Object.assign(new Event("navigate"), { destination: { url: "https://a.example/#in-page" }, navigationType: "push" }),
    );
    await wait();
    Object.assign(navigation, { canGoBack: false, canGoForward: true });
    askToLeave();
    expect(await back).toEqual({ kind: "history", back: false, forward: true, active: true });
  });

  it("stays quiet when the page lets go", async () => {
    hold = false;
    const said = vi.fn();
    void run().then(said);
    navigate({ destination: { url: "https://a.example/next" }, navigationType: "push" });
    await wait();
    expect(said).not.toHaveBeenCalled();
  });

  it("leaves nothing on the page and changes none of its functions", async () => {
    const before = Reflect.ownKeys(window);
    const add = window.addEventListener;
    const report = run();
    navigate({ destination: { url: "https://a.example/next" }, navigationType: "push" });
    await report;
    expect(Reflect.ownKeys(window)).toEqual(before);
    expect(window.addEventListener).toBe(add);
  });

  it("sends a held form again exactly once, with what the person sent", async () => {
    const sent: Array<Record<string, unknown>> = [];
    vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(function (this: HTMLFormElement) {
      sent.push({
        action: this.action,
        method: this.method,
        enctype: this.enctype,
        fields: [...this.elements].map((field) => [(field as HTMLInputElement).name, (field as HTMLInputElement).value]),
      });
    });
    document.body.innerHTML = `<form enctype="multipart/form-data"><input name="submit" value="x"><button name="go" value="yes"></button></form>`;
    const data = new FormData();
    data.append("submit", "x");
    data.append("go", "yes");
    const report = run("zeros-again-7");
    navigate({
      destination: { url: "https://a.example/save" },
      navigationType: "push",
      formData: data,
      sourceElement: document.querySelector("button"),
    });
    expect(await report).toMatchObject({ kind: "form", url: "https://a.example/save" });
    expect(sent).toEqual([]);
    window.dispatchEvent(new Event("zeros-again-7"));
    window.dispatchEvent(new Event("zeros-again-7"));
    expect(sent).toEqual([
      {
        action: "https://a.example/save",
        method: "post",
        enctype: "multipart/form-data",
        fields: [["submit", "x"], ["go", "yes"]],
      },
    ]);
  });
});
