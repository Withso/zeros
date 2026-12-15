import { describe, expect, it } from "vitest";
import type { WorkspaceState } from "../../../state/store";
import type { WorkbenchTab } from "../tab-model";
import { shownWorkbenchFile } from "../shown-file";

const folder = "/Users/me/zeros/feature";

function state(tabs: WorkbenchTab[], activeId: string, active: string | null = folder): WorkspaceState {
  return {
    activeChatId: null,
    chats: [],
    newAgentFolder: active,
    lastWorkspaceFolder: null,
    workbenchByScope: { [folder]: { tabs, activeId } },
  } as unknown as WorkspaceState;
}

const fixed = (filePath?: string): WorkbenchTab => ({ id: "files", type: "files", title: "Files", fixed: true, filePath });

describe("shownWorkbenchFile", () => {
  it("returns the file the active Files tab shows", () => {
    expect(shownWorkbenchFile(state([fixed("src/app.ts")], "files"))).toEqual({ folder, path: "src/app.ts" });
  });

  it("returns an extra File tab's file", () => {
    const tab: WorkbenchTab = { id: "file-2", type: "files", title: "readme.md", filePath: "README.md" };
    expect(shownWorkbenchFile(state([fixed(), tab], "file-2"))).toEqual({ folder, path: "README.md" });
  });

  it("is null without a shown workspace file", () => {
    const changes: WorkbenchTab = { id: "changes", type: "changes", title: "Changes", filePath: "src/app.ts" };
    const skill = { id: "skill", type: "files", title: "SKILL.md", filePath: "SKILL.md", skillSource: {} } as WorkbenchTab;
    expect(shownWorkbenchFile(state([fixed()], "files"))).toBeNull();
    expect(shownWorkbenchFile(state([fixed("a.ts"), changes], "changes"))).toBeNull();
    expect(shownWorkbenchFile(state([fixed("a.ts"), skill], "skill"))).toBeNull();
    expect(shownWorkbenchFile(state([fixed("a.ts")], "files", null))).toBeNull();
  });
});
