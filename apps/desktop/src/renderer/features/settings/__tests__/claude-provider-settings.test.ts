import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getClaudeAutoCompactWindow,
  setClaudeAutoCompactWindow,
  setClaudeIdleCompactionEnabled,
  setClaudeOutputStyle,
} from "../../agent/reliability-settings";
import { ClaudeProviderSettings } from "../claude-provider-settings";

beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  setClaudeIdleCompactionEnabled(false);
  setClaudeOutputStyle("Default");
  setClaudeAutoCompactWindow(null);
});
afterEach(() => vi.unstubAllGlobals());

const idleSwitch = (html: string) => html.match(/<button[^>]*id="claude-idle-compaction"[^>]*>/)?.[0];

describe("Claude provider settings", () => {
  it("places the default-off Idle compaction switch after Keep sessions active", () => {
    const html = renderToStaticMarkup(createElement(ClaudeProviderSettings, { onChange: vi.fn() }));
    expect(html.indexOf("Auto memory")).toBeLessThan(html.indexOf("Keep sessions active"));
    expect(html.indexOf("Keep sessions active")).toBeLessThan(html.indexOf("Idle compaction"));
    expect(html).toContain("While the session is idle");
    expect(idleSwitch(html)).toContain('aria-checked="false"');
    expect(html).toContain('for="claude-idle-compaction"');
  });

  it("restores the same persisted On choice on the next Settings mount", () => {
    setClaudeIdleCompactionEnabled(true);
    const html = renderToStaticMarkup(createElement(ClaudeProviderSettings, { onChange: vi.fn() }));
    expect(idleSwitch(html)).toContain('aria-checked="true"');
  });

  it("leads with Output style for new chats, showing the saved style", () => {
    setClaudeOutputStyle("Learning");
    const html = renderToStaticMarkup(createElement(ClaudeProviderSettings, { onChange: vi.fn() }));
    expect(html.indexOf("Output style")).toBeLessThan(html.indexOf("Auto memory"));
    expect(html).toContain("For new chats. Open chats keep theirs.");
    expect(html).toContain(`aria-label="Claude output style"`);
  });

  it("offers Auto-compact at before Idle compaction, defaulting to Claude's own rule", () => {
    const html = renderToStaticMarkup(createElement(ClaudeProviderSettings, { onChange: vi.fn() }));
    expect(html.indexOf("Keep sessions active")).toBeLessThan(html.indexOf("Auto-compact at"));
    expect(html.indexOf("Auto-compact at")).toBeLessThan(html.indexOf("Idle compaction"));
    expect(html).toContain(`aria-label="Claude auto-compact at"`);
    expect(getClaudeAutoCompactWindow()).toBeNull();
  });

  it("keeps only offered windows of at least 100K", () => {
    setClaudeAutoCompactWindow(150_000);
    expect(getClaudeAutoCompactWindow()).toBe(150_000);
    setClaudeAutoCompactWindow(50_000 as never);
    expect(getClaudeAutoCompactWindow()).toBeNull();
    setClaudeAutoCompactWindow(null);
    expect(getClaudeAutoCompactWindow()).toBeNull();
  });
});
