import { describe, expect, it } from "vitest";
import { composerModeInstruction } from "../composer-mode";

describe("native Design authoring instructions", () => {
  it("ignores persisted mode and revision", () => {
    expect(composerModeInstruction("design", 19)).toBe(composerModeInstruction("code", 0));
    expect(composerModeInstruction("design", 19)).not.toMatch(/Current composer mode|expectedRevision|design_mode_set/i);
  });
  it("describes native page membership", () => {
    const instruction = composerModeInstruction("code");
    expect(instruction).toContain("meta/canvas.json");
    expect(instruction).toContain("<page.folder>/<name>.html");
    expect(instruction).toContain("that page's frames array");
    expect(instruction).not.toContain("pages[0].frames");
    expect(instruction).toContain("data-name");
    expect(instruction).toContain("data-oid");
  });
  it("limits normal reads to the edit source when Design context is supplied", () => {
    const instruction = composerModeInstruction("code");
    expect(instruction).toContain("Read only the source you will edit");
    expect(instruction).not.toContain("read the Zeros Design skill named in context");
    expect(instruction).toContain("Registration at meta/design.toml changes only through Zeros lifecycle operations");
    expect(instruction).not.toContain("Link ../tokens.css");
    expect(instruction).not.toContain("Legacy root design.toml");
    expect(instruction.length).toBeLessThan(2200);
  });
  it("requires an API pageId for multi-page frame creation and duplication", () => {
    const instruction = composerModeInstruction("code", undefined, "api");
    expect(instruction).toContain("pageId");
    expect(instruction).toContain("design_frame_duplicate");
    expect(instruction).toContain("several pages");
    expect(instruction).toContain("meta/design.toml");
  });
  it("authorizes ordinary provider file tools without an API save loop", () => {
    const instruction = composerModeInstruction("code");
    expect(instruction).toContain("Write, Edit, patch and Bash");
    expect(instruction).toContain("canvas.json");
    expect(instruction).not.toMatch(/current composer mode|expectedRevision|design_mode_set/i);
    expect(instruction).toContain("No Design API apply or publish");
    expect(instruction).not.toContain("Never write Design source");
    expect(instruction).not.toContain("apply semantic edits");
  });
  it("keeps Code inspection and provider permissions independent", () => {
    const instruction = composerModeInstruction("code");
    expect(instruction).toContain("Follow the user's request");
    expect(instruction).toContain("default to editing Design source");
    expect(instruction).not.toContain("Design writes require Design mode");
    expect(instruction).toContain("Provider Plan and permission settings still apply");
  });
  it("keeps the cloud API authoring workflow and exact revision", () => {
    const instruction = composerModeInstruction("code", undefined, "api");
    expect(instruction).toContain("design_transaction_apply");
    expect(instruction).toContain("design_frame_create");
    expect(instruction).not.toMatch(/current composer mode|expectedRevision|design_mode_set/i);
    expect(instruction).not.toContain("Use your normal Read, Write, Edit");
    expect(instruction).not.toContain("No Design API apply or publish");
  });
  it("states cloud authoring policy without claiming OS write denial", () => {
    const instruction = composerModeInstruction("code", undefined, "api");
    expect(instruction).toContain("Author designs through the Design API");
    expect(instruction).toContain("workspace VM, which is the isolation boundary");
    expect(instruction).toContain("no agent sandbox");
    expect(instruction).toContain("share the non-root engine identity");
    expect(instruction).toContain("can read engine and other-conversation state");
    expect(instruction).not.toContain("engine data stays private");
    expect(instruction).not.toContain("Native file writes to Design are unavailable");
    expect(instruction).toContain("Provider Plan and permission settings still apply");
    expect(instruction).not.toMatch(/current composer mode|expectedRevision|design_mode_set/i);
  });
});
