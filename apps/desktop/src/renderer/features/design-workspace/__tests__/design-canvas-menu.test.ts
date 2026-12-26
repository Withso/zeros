import { describe, expect, it } from "vitest";

import { designMenuTarget } from "../design-canvas-menu";
import { designCommand } from "../design-palette";

describe("what a right-click selects", () => {
  const layers = [{ oid: "word" }, { oid: "card" }, { oid: "row" }];
  const at = (input: Partial<Parameters<typeof designMenuTarget>[0]>) =>
    designMenuTarget({ layers, selected: [], frameSelected: false, deepest: false, hostOf: (oid) => oid, ...input });

  it("takes the layer pointed at", () => {
    expect(at({})).toEqual({ keep: false, layer: "word" });
    expect(at({ selected: ["elsewhere"] })).toEqual({ keep: false, layer: "word" });
  });

  it("keeps what is selected and lies there, unless ⌘ asks for the deepest", () => {
    expect(at({ selected: ["card", "elsewhere"] })).toEqual({ keep: true });
    expect(at({ frameSelected: true })).toEqual({ keep: true });
    expect(at({ selected: ["card"], deepest: true })).toEqual({ keep: false, layer: "word" });
  });

  it("takes the frame where no layer is, and an instance for its parts", () => {
    expect(at({ layers: [] })).toEqual({ keep: false, layer: null });
    expect(at({ hostOf: () => "instance" })).toEqual({ keep: false, layer: "instance" });
    expect(at({ hostOf: () => "instance", deepest: true })).toEqual({ keep: false, layer: "word" });
    // Once inside, the part next to the selected one, like a click.
    const hostOf = (oid: string) => ["word", "icon"].includes(oid) ? "instance" : oid;
    expect(at({ selected: ["icon"], hostOf })).toEqual({ keep: false, layer: "word" });
    expect(at({ selected: ["elsewhere"], hostOf })).toEqual({ keep: false, layer: "instance" });
  });
});

it("knows every command the menu shows", () => {
  for (const id of ["copy", "duplicate", "frame-selection"]) expect(designCommand(id)?.shortcut).toBeTruthy();
});
