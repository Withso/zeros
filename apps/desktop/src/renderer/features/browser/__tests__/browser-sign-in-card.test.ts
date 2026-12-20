// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BrowserNoticeStack } from "../browser-notice-stack";
import {
  browserNoticeTabHost,
  browserNotices,
  resetBrowserNoticesForTests,
} from "../browser-notice-store";
import { showBrowserSignInNotice } from "../browser-sign-in-card";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
if (!("ResizeObserver" in globalThis)) {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
}

const TAB = browserNoticeTabHost("/work/web", "tab-1");
let root: Root | null = null;
let host: HTMLDivElement | null = null;
const mount = () => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(React.createElement(BrowserNoticeStack, { host: TAB })));
  return host;
};
const button = (view: HTMLElement, label: string) =>
  [...view.querySelectorAll("button")].find((entry) => entry.textContent === label)!;
const type = (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

beforeEach(() => resetBrowserNoticesForTests());
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe("HTTP sign-in card", () => {
  it("asks first, then takes a username and password and sends them once", async () => {
    const submit = vi.fn(async () => true);
    const view = mount();
    act(() => showBrowserSignInNotice(TAB, "https://intranet.example", submit));
    expect(view.textContent).toContain("intranet.example needs a username and password");
    expect(view.querySelector('input[type="password"]')).toBeNull();

    act(() => button(view, "Sign in").click());
    expect(view.textContent).toContain("Sign in to intranet.example");
    const username = view.querySelector<HTMLInputElement>('input[aria-label="Username"]')!;
    const password = view.querySelector<HTMLInputElement>('input[aria-label="Password"]')!;
    expect(password.type).toBe("password");
    expect(password.autocomplete).toBe("off");
    act(() => {
      type(username, "ada");
      type(password, "secret");
    });
    await act(async () => {
      password.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(submit).toHaveBeenCalledWith("ada", "secret");
    expect(browserNotices(TAB)).toEqual([]);
  });

  it("asks again when main refused, and does nothing without a username", async () => {
    const submit = vi.fn(async () => false);
    const view = mount();
    act(() => showBrowserSignInNotice(TAB, "https://intranet.example", submit));
    act(() => button(view, "Sign in").click());
    await act(async () => button(view, "Sign in").click());
    expect(submit).not.toHaveBeenCalled();
    act(() => type(view.querySelector<HTMLInputElement>('input[aria-label="Username"]')!, "ada"));
    await act(async () => button(view, "Sign in").click());
    expect(submit).toHaveBeenCalledWith("ada", "");
    expect(view.textContent).toContain("That request expired. Load the page again, then sign in.");
    expect(view.querySelector('input[type="password"]')).toBeNull();
  });

  it("starts empty again after a refusal, never resending the old username", async () => {
    const submit = vi.fn(async () => false);
    const view = mount();
    act(() => showBrowserSignInNotice(TAB, "https://intranet.example", submit));
    act(() => button(view, "Sign in").click());
    act(() => type(view.querySelector<HTMLInputElement>('input[aria-label="Username"]')!, "ada"));
    await act(async () => button(view, "Sign in").click());
    expect(submit).toHaveBeenCalledTimes(1);
    // The fields are new and empty, so Sign in has nothing to send.
    act(() => button(view, "Sign in").click());
    expect(view.querySelector<HTMLInputElement>('input[aria-label="Username"]')!.value).toBe("");
    await act(async () => button(view, "Sign in").click());
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("keeps open fields when the site asks again while the person types", async () => {
    const submit = vi.fn(async () => true);
    const view = mount();
    act(() => showBrowserSignInNotice(TAB, "https://intranet.example", submit));
    act(() => button(view, "Sign in").click());
    const username = view.querySelector<HTMLInputElement>('input[aria-label="Username"]')!;
    act(() => type(username, "ada"));
    // A page polling a protected address raises the challenge again.
    act(() => showBrowserSignInNotice(TAB, "https://intranet.example", submit));
    expect(view.querySelector<HTMLInputElement>('input[aria-label="Username"]')).toBe(username);
    expect(username.value).toBe("ada");
    await act(async () => button(view, "Sign in").click());
    expect(submit).toHaveBeenCalledWith("ada", "");
  });

  it("goes away on Cancel without sending anything", () => {
    const submit = vi.fn(async () => true);
    const view = mount();
    act(() => showBrowserSignInNotice(TAB, "https://intranet.example", submit));
    act(() => button(view, "Sign in").click());
    act(() => button(view, "Cancel").click());
    expect(submit).not.toHaveBeenCalled();
    expect(browserNotices(TAB)).toEqual([]);
  });
});
