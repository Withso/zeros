// @vitest-environment jsdom
import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PromptInputTextarea } from "../elements/prompt-input";
import { InputGroupTextarea } from "../input-group";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("textarea refs", () => {
  it("PromptInputTextarea hands its ref to the real textarea, without a ref warning", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const ref = createRef<HTMLTextAreaElement>();
    act(() => root.render(createElement(PromptInputTextarea, { ref, defaultValue: "" })));
    expect(ref.current).toBeInstanceOf(HTMLTextAreaElement);
    expect(ref.current?.dataset.slot).toBe("prompt-input-textarea");
    expect(error.mock.calls.flat().join(" ")).not.toMatch(/cannot be given refs/);
  });

  it("InputGroupTextarea forwards its ref", () => {
    const ref = createRef<HTMLTextAreaElement>();
    act(() => root.render(createElement(InputGroupTextarea, { ref })));
    expect(ref.current).toBe(host.querySelector("textarea"));
  });
});
