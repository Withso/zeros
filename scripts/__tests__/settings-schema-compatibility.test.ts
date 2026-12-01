import Ajv from "ajv";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import repoSchema from "../../apps/marketing/public/schemas/settings.repo.schema.json";
import userSchema from "../../apps/marketing/public/schemas/settings.schema.json";
import workspaceSchema from "../../apps/marketing/public/schemas/settings.workspace.schema.json";

const ajv = new Ajv({ strict: false });
addFormats(ajv);
const legacy = {
  git: {
    base_branch: "main",
    archive_on_merge: true,
    delete_branch_on_archive: true,
  },
  scripts: {
    setup: "pnpm install",
    auto_run_after_setup: true,
    run_mode: "concurrent",
  },
};
const oldWorkspacePath = { workspaces: { path: "/tmp/old-worktrees" } };

describe("published settings schema compatibility", () => {
  it("accepts old repository files while rejecting unknown top-level keys", () => {
    const validate = ajv.compile(repoSchema);
    expect(validate({ ...legacy, ...oldWorkspacePath })).toBe(true);
    expect(
      validate({ ...legacy, workspace: oldWorkspacePath.workspaces }),
    ).toBe(false);
  });

  it("accepts old user and workspace files with the same layer restrictions", () => {
    expect(
      ajv.validate(userSchema, {
        ...legacy,
        ...oldWorkspacePath,
        models: { default: "fable-5", review: "old-review-model" },
      }),
    ).toBe(true);
    const validateWorkspace = ajv.compile(workspaceSchema);
    expect(validateWorkspace(legacy)).toBe(true);
    expect(validateWorkspace({ ...legacy, ...oldWorkspacePath })).toBe(false);
  });

  it("offers the restored keys and preserves their original types", () => {
    expect(ajv.validate(repoSchema, { models: { review: "gpt-5.4" } })).toBe(true);
    expect(ajv.validate(repoSchema, { models: { default: "gpt-5.4" } })).toBe(false);
    for (const schema of [repoSchema, userSchema, workspaceSchema]) {
      expect(schema.properties.git.properties).toHaveProperty("archive_on_merge");
      expect(schema.properties.git.properties).toHaveProperty("delete_branch_on_archive");
      expect(ajv.validate(schema, { scripts: { run_mode: "concurrent" } })).toBe(true);
      expect(ajv.validate(schema, { scripts: { run_mode: "sometimes" } })).toBe(false);
    }
  });
});
