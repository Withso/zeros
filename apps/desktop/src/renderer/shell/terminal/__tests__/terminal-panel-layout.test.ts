import { beforeEach, describe, expect, it } from "vitest";

import {
  DEFAULT_TERMINAL_PANEL_LAYOUT,
  TERMINAL_PANEL_DEFAULT_PCT,
  clampTerminalPanelHeightPct,
  normalizeTerminalPanelLayout,
  selectTerminalPanelLayout,
  useTerminalPanelLayoutStore,
} from "../terminal-panel-layout";

const personal = "/terminal-fixtures/personal";
const organizationLocal = "/terminal-fixtures/organization-local";
const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const layout = (scope: string) => selectTerminalPanelLayout(useTerminalPanelLayoutStore.getState(), scope);

describe("terminal-panel layout", () => {
  beforeEach(() => {
    useTerminalPanelLayoutStore.setState(useTerminalPanelLayoutStore.getInitialState(), true);
  });

  it("defaults to an expanded 50/50 split", () => {
    expect(layout(personal)).toEqual({
      expanded: true,
      heightPct: 50,
    });
  });

  it("restores independent collapse and resize state when switching placements", () => {
    const store = useTerminalPanelLayoutStore.getState();
    store.setHeightPct(63, personal);
    store.setExpanded(false, personal);
    expect(layout(organizationLocal)).toEqual(DEFAULT_TERMINAL_PANEL_LAYOUT);
    store.setHeightPct(22, organizationLocal);
    expect(layout(cloud)).toEqual(DEFAULT_TERMINAL_PANEL_LAYOUT);
    expect(layout(personal)).toEqual({ expanded: false, heightPct: 63 });
    expect(layout(organizationLocal)).toEqual({ expanded: true, heightPct: 22 });
  });

  it("centers and expands on reset", () => {
    const store = useTerminalPanelLayoutStore.getState();
    store.setHeightPct(70, cloud);
    store.setExpanded(false, cloud);
    store.setExpanded(false, organizationLocal);
    store.reset(cloud);

    expect(layout(cloud)).toEqual({
      expanded: true,
      heightPct: TERMINAL_PANEL_DEFAULT_PCT,
    });
    expect(layout(organizationLocal).expanded).toBe(false);
  });

  it("sanitizes corrupt persisted percentages and malformed layouts", () => {
    expect(clampTerminalPanelHeightPct(Number.NaN)).toBe(50);
    expect(clampTerminalPanelHeightPct(-20)).toBe(5);
    expect(clampTerminalPanelHeightPct(120)).toBe(95);
    expect(
      normalizeTerminalPanelLayout({ expanded: false, heightPct: 67 }),
    ).toEqual({ expanded: false, heightPct: 67 });
    expect(
      normalizeTerminalPanelLayout({ expanded: "no", heightPct: -2 }),
    ).toEqual({ expanded: true, heightPct: 5 });
    expect(normalizeTerminalPanelLayout({})).toEqual({
      expanded: true,
      heightPct: 50,
    });
    expect(normalizeTerminalPanelLayout(null)).toEqual({
      expanded: true,
      heightPct: 50,
    });
    expect(normalizeTerminalPanelLayout([1, 2])).toEqual({
      expanded: true,
      heightPct: 50,
    });
  });
});
