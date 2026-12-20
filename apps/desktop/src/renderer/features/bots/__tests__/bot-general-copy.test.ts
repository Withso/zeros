// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../platform/cloud-bots", () => ({}));

import { generalCopy, LifecycleConfirm } from "../bot-general";

// This release investigates committed files and reports; it never creates,
// edits or deletes workspace sessions.
const UNSUPPORTED = /child session|pull request|review(s|ing)? (each|the) fix|its sessions|sessions it started are deleted|replays? work/i;

describe("General copy", () => {
  const all = [
    generalCopy.instructionsPlaceholder,
    generalCopy.instructionsHint("Scout"),
    generalCopy.restore("Scout"),
    generalCopy.resume("Scout"),
    generalCopy.pause("Scout"),
    generalCopy.archive("Scout"),
    generalCopy.delete("Scout"),
    ...Object.values(generalCopy.archiveConfirm("Scout")),
    ...Object.values(generalCopy.deleteConfirm("Scout")),
  ];

  it("describes read-only investigation and makes no unsupported promises", () => {
    expect(generalCopy.instructionsPlaceholder).toBe("e.g. Cite file paths and line numbers for each finding");
    expect(generalCopy.instructionsHint("Scout")).toBe("Scout reviews committed files and reports findings.");
    for (const line of all) {
      expect(line).not.toMatch(UNSUPPORTED);
      expect(line).not.toContain(";");
    }
  });

  it("says Pause stops new messages and Resume never sends the queue", () => {
    expect(generalCopy.pause("Scout")).toBe("Stop new messages until you resume. Queued messages stay.");
    expect(generalCopy.resume("Scout")).toBe("Scout is paused. Resume to send again. Queued messages wait for you.");
  });

  it("says Archive and Delete act on the Bot's own history and queue, never linked sessions", () => {
    expect(generalCopy.archive("Scout")).toContain("keep its history and queue");
    expect(generalCopy.delete("Scout")).toBe("Permanently delete Scout, its history and its queue. Linked workspace sessions stay.");
    expect(generalCopy.archiveConfirm("Scout").body).toContain("queued messages are kept");
    expect(generalCopy.archiveConfirm("Scout").body).toContain("Linked workspace sessions aren’t affected");
    expect(generalCopy.deleteConfirm("Scout").body).toContain("its history and its queued messages are deleted for good");
    expect(generalCopy.deleteConfirm("Scout").body).toContain("Linked workspace sessions aren’t deleted");
  });
});

describe("LifecycleConfirm", () => {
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
  });

  it("renders the Delete confirmation's copy and action", () => {
    const onConfirm = vi.fn();
    act(() => root.render(createElement(LifecycleConfirm, { kind: "delete", name: "Scout", busy: false, onCancel: vi.fn(), onConfirm })));
    const dialog = document.querySelector("[data-bot-confirm='delete']")!;
    expect(dialog.textContent).toContain("Delete Scout?");
    expect(dialog.textContent).toContain(generalCopy.deleteConfirm("Scout").body);
    act(() => { (dialog.querySelector("[data-bot-confirm-action='delete']") as HTMLElement).click(); });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});
