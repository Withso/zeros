// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DesignAddableSections, DesignCardAdd, useDesignAddedRow, useDesignSectionHidden, type DesignAddableSection,
} from "../design-addable-sections";
import { InspectorSection } from "../design-inspector-kit";

const section = (props: { empty: boolean; addable?: boolean }) =>
  createElement(
    InspectorSection,
    {
      title: "Transform",
      empty: props.empty,
      addable: props.addable ? { id: "transform", onAdd: () => {} } : undefined,
    },
    createElement("p", null, "body"),
  );

const inProvider = (child: ReturnType<typeof section>) =>
  renderToStaticMarkup(
    createElement(DesignAddableSections, { selectionKey: "home-heading", children: child }),
  );

// Regression: an unstyled frame showed six empty section headers (Stroke,
// Effects, Typography, Transform, Transition, Motion). Only the sections in
// use show; Add property lists the rest.
describe("addable inspector sections", () => {
  it("draws nothing for an empty optional section inside the Style editor", () => {
    expect(inProvider(section({ empty: true, addable: true }))).toBe("");
  });

  it("shows an optional section once it is in use", () => {
    const markup = inProvider(section({ empty: false, addable: true }));
    expect(markup).toContain("Transform");
    expect(markup).toContain("body");
  });

  it("keeps a section that is not addable, and any section outside the editor", () => {
    expect(inProvider(section({ empty: true }))).toContain("Transform");
    expect(renderToStaticMarkup(section({ empty: true, addable: true }))).toContain(
      "Transform",
    );
  });
});

describe("the plus in the style card's head", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  function Row({ title, empty, addable }: { title: string; empty: boolean; addable?: DesignAddableSection }) {
    const hidden = useDesignSectionHidden(addable, empty, title);
    return hidden || (empty && (!addable || addable.written)) ? null : createElement("label", { "data-design-style-property": addable?.field }, title, createElement("input"));
  }
  const show = (rows: readonly Parameters<typeof Row>[0][], selectionKey = "hero") =>
    act(() => root.render(createElement(DesignAddableSections, {
      selectionKey,
      children: createElement("div", { "data-design-inspector": "" },
        createElement(DesignCardAdd), rows.map((row) => createElement(Row, { key: row.title, ...row }))),
    })));
  const plus = () => host.querySelector<HTMLButtonElement>("[data-design-card-add]");
  const press = (element: Element, key: string) =>
    act(() => void element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
  const offered = () => [...document.querySelectorAll("[data-design-add-section]")];
  const open = () => press(plus()!, "Enter");
  const choose = async (title: string) => {
    open();
    press(offered().find((item) => item.textContent === title)!, "Enter");
    await act(() => new Promise((resolve) => setTimeout(resolve, 120)));
  };

  const RADIUS = { title: "Radius", empty: true, addable: { id: "radius", field: "border-radius" } } as const;

  it("lists what the rows leave out, in their order, and goes when nothing is left", () => {
    show([{ title: "Opacity", empty: true, addable: { id: "opacity" } }, { title: "Stroke", empty: false, addable: { id: "stroke" } }, RADIUS]);
    open();
    expect(offered().map((item) => item.textContent)).toEqual(["Radius", "Opacity"]);
    show([{ title: "Stroke", empty: false, addable: { id: "stroke" } }]);
    expect(plus()).toBeNull();
  });

  it("shows a chosen row with its number ready, until something else is selected", async () => {
    show([RADIUS]);
    expect(host.querySelector("label")).toBeNull();
    await choose("Radius");
    expect(host.querySelector("label")?.textContent).toBe("Radius");
    expect(document.activeElement).toBe(host.querySelector("input"));
    show([RADIUS], "heading");
    expect(host.querySelector("label")).toBeNull();
    expect(plus()).not.toBeNull();
  });

  it("offers a written value again once it is gone", async () => {
    const onAdd = vi.fn();
    const stroke = (empty: boolean) => [{ title: "Stroke", empty, addable: { id: "stroke", written: true, onAdd } }] as const;
    show(stroke(true));
    await choose("Stroke");
    expect(onAdd).toHaveBeenCalledOnce();
    show(stroke(false));
    expect(plus()).toBeNull();
    show(stroke(true));
    open();
    expect(offered()).toHaveLength(1);
  });

  it("leaves the keys alone when the person has gone on", async () => {
    const elsewhere = document.body.appendChild(document.createElement("input"));
    show([{ ...RADIUS, addable: { ...RADIUS.addable, onAdd: () => elsewhere.focus() } }]);
    await choose("Radius");
    expect(document.activeElement).toBe(elsewhere);
    elsewhere.remove();
  });
});

describe("a paint just added", () => {
  let host: HTMLDivElement;
  let root: Root;
  let show: (kind: "stroke", save: Promise<unknown>) => void;
  function Paint({ owner, present }: { owner: string; present: boolean }) {
    const [pending, begin] = useDesignAddedRow(owner, present ? ["stroke" as const] : []);
    show = begin;
    return present ? "saved" : pending ? "added" : "none";
  }
  const render = (present: boolean, owner = "hero") => act(() => root.render(createElement(Paint, { owner, present })));
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    host = document.createElement("div");
    root = createRoot(host);
    render(false);
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("is a row until its save reads back", async () => {
    await act(async () => show("stroke", Promise.resolve()));
    expect(host.textContent).toBe("added");
    render(true);
    render(false);
    expect(host.textContent).toBe("none");
  });

  // Regression: an undo faster than the read back left a row for a stroke the
  // layer didn't have, for as long as it stayed selected.
  it("goes on its own when an undo was faster", async () => {
    await act(async () => show("stroke", Promise.resolve()));
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(host.textContent).toBe("none");
  });

  it("goes at once when the save fails or another layer is selected", async () => {
    await act(async () => show("stroke", Promise.reject(new Error("refused"))));
    expect(host.textContent).toBe("none");
    await act(async () => show("stroke", new Promise(() => {})));
    render(false, "heading");
    expect(host.textContent).toBe("none");
  });
});
