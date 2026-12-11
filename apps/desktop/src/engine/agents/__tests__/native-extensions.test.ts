import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { nativeExtensionInventory } from "../native-extensions";
import { createExtensionResource } from "../../../renderer/features/agent-extensions/extensions-cache";

describe("native extension declarations", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(os.tmpdir(), "zeros-native-extensions-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));
  const write = (file: string, doc: unknown) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(doc));
  };
  it("discovers Cursor local development plugins and their skills and MCP declarations", () => {
    const plugin = path.join(home, ".cursor/plugins/local/example");
    write(path.join(plugin, ".cursor-plugin/plugin.json"), { name: "example" });
    write(path.join(plugin, ".mcp.json"), {
      mcpServers: { notes: { command: "do-not-run" } },
    });
    mkdirSync(path.join(plugin, "skills/review"), { recursive: true });
    writeFileSync(
      path.join(plugin, "skills/review/SKILL.md"),
      "---\nname: review\ndescription: Review changes\n---\nReview.",
    );
    for (const category of ["plugins", "skills", "mcp"] as const) {
      const result = nativeExtensionInventory(
        { provider: "cursor", category },
        { home, env: {} },
      );
      expect(result.entries).toHaveLength(1);
      expect(result.entries[0].status).toBe("found");
    }
  });
  it("reads plugin-declared component paths and inline MCP without following escaping paths", () => {
    const plugin = path.join(home, ".cursor/plugins/local/custom");
    write(path.join(plugin, ".cursor-plugin/plugin.json"), {
      name: "custom",
      mcpServers: ["./config/tools.json", "../../outside.json"],
      skills: ["./workflows"],
    });
    write(path.join(plugin, "config/tools.json"), {
      mcpServers: { tools: { command: "do-not-run" } },
    });
    mkdirSync(path.join(plugin, "workflows/review"), { recursive: true });
    writeFileSync(
      path.join(plugin, "workflows/review/SKILL.md"),
      "---\nname: review\ndescription: Review\n---\nReview.",
    );
    const mcp = nativeExtensionInventory(
      { provider: "cursor", category: "mcp" },
      { home, env: {} },
    );
    expect(mcp.entries.map((entry) => entry.name)).toEqual(["custom / tools"]);
    expect(mcp.partial).toBe(true);
    expect(
      nativeExtensionInventory(
        { provider: "cursor", category: "skills" },
        { home, env: {} },
      ).entries,
    ).toHaveLength(1);
  });
  it.each([
    {
      provider: "claude",
      file: ".claude.json",
      text: JSON.stringify({ mcpServers: { notes: { command: "node" } } }),
    },
    {
      provider: "codex",
      file: ".codex/config.toml",
      text: '[mcp_servers.notes]\ncommand = "node"\n',
    },
    {
      provider: "cursor",
      file: ".cursor/mcp.json",
      text: JSON.stringify({ mcpServers: { notes: { command: "node" } } }),
    },
  ] as const)(
    "retains confirmed $provider MCP rows across a malformed refresh, then clears a confirmed deletion",
    async ({ provider, file: relative, text }) => {
      const file = path.join(home, relative);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
      const resource = createExtensionResource(async (query) =>
        nativeExtensionInventory(query, { home, env: {} }),
      );
      const key = resource.key({ category: "mcp", provider });
      const refresh = async () => {
        resource.cache.invalidate(key);
        await resource.cache.load(key, () => resource.fetch(key));
        return resource.cache.getSnapshot(key).data!;
      };
      const first = await refresh();
      expect(first.entries.map((entry) => entry.name)).toEqual(["notes"]);

      writeFileSync(file, "[incomplete");
      const failed = await refresh();
      expect(failed.warnings).toEqual([`Could not read ${file}.`]);
      expect(failed.entries).toMatchObject([
        {
          name: "notes",
          statusDetail: expect.stringContaining("Last reported"),
        },
      ]);
      expect(failed.partial).toBe(true);

      const other = resource.key({
        category: "mcp",
        provider,
        repoRoot: path.join(home, "repo"),
      });
      await resource.cache.load(other, () => resource.fetch(other));
      expect(resource.cache.getSnapshot(other).data?.entries).toEqual([]);

      writeFileSync(file, text);
      const repaired = await refresh();
      expect(repaired.entries).toEqual(first.entries);
      expect(repaired.partial).not.toBe(true);
      expect(repaired.warnings).toEqual([]);

      rmSync(file);
      const removed = await refresh();
      expect(removed.entries).toEqual([]);
      expect(removed.partial).not.toBe(true);
    },
  );

  it.each(["unreadable", "oversized"])(
    "marks a %s native config read as partial",
    (failure) => {
      const file = path.join(home, ".cursor/mcp.json");
      if (failure === "unreadable") mkdirSync(file, { recursive: true });
      else {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, " ".repeat(4 * 1024 * 1024 + 1));
      }
      expect(
        nativeExtensionInventory(
          { category: "mcp", provider: "cursor" },
          { home, env: {} },
        ),
      ).toMatchObject({ partial: true, warnings: [`Could not read ${file}.`] });
    },
  );

  it("does not flatten Claude project configs into user inventory or expose credentials", () => {
    const repoRoot = path.join(home, "repo");
    write(path.join(home, ".claude.json"), {
      mcpServers: {
        global: { url: "https://server", headers: { Authorization: "SECRET" } },
      },
      projects: {
        [repoRoot]: {
          mcpServers: { local: { command: "node", env: { TOKEN: "SECRET" } } },
        },
        "/other": { mcpServers: { foreign: { command: "node" } } },
      },
    });
    const user = nativeExtensionInventory(
      { category: "mcp", provider: "claude" },
      { home, env: {} },
    );
    const repo = nativeExtensionInventory(
      { category: "mcp", provider: "claude", repoRoot },
      { home, env: {} },
    );
    expect(user.entries.map((entry) => entry.name)).toEqual(["global"]);
    expect(repo.entries.map((entry) => entry.name)).toEqual([
      "This repository / local",
    ]);
    expect(JSON.stringify([user, repo])).not.toContain("SECRET");
  });
  it("carries a disabled plugin's status to its MCP components without executing hooks", () => {
    const plugin = path.join(home, "installed");
    write(path.join(home, ".claude/settings.json"), {
      enabledPlugins: { "tools@market": false },
    });
    write(path.join(home, ".claude/plugins/installed_plugins.json"), {
      plugins: { "tools@market": [{ scope: "user", installPath: plugin }] },
    });
    write(path.join(plugin, ".mcp.json"), {
      mcpServers: { tools: { command: "must-never-execute" } },
    });
    expect(
      nativeExtensionInventory(
        { category: "mcp", provider: "claude" },
        { home, env: {} },
      ).entries[0]?.status,
    ).toBe("disabled");
    const plugins = nativeExtensionInventory(
      { category: "plugins", provider: "claude" },
      { home, env: {} },
    );
    expect(plugins.entries).toHaveLength(1);
    expect(plugins.entries[0]?.components).toContain("MCP");
  });
  it("honors custom provider homes and labels app config as declarations", () => {
    const native = path.join(home, "custom");
    mkdirSync(native);
    writeFileSync(
      path.join(native, "config.toml"),
      '[mcp_servers.tools]\ncommand="node"\nenabled=false\n[apps.notes]\nenabled=true\n',
    );
    const options = { home, env: { CODEX_HOME: native } };
    expect(
      nativeExtensionInventory({ category: "mcp", provider: "codex" }, options)
        .entries[0]?.status,
    ).toBe("disabled");
    expect(
      nativeExtensionInventory({ category: "apps", provider: "codex" }, options)
        .entries[0]?.name,
    ).toBe("notes");
    expect(
      nativeExtensionInventory(
        { category: "apps", provider: "cursor" },
        { home, env: {} },
      ).note,
    ).toContain("does not expose");
  });
  it("keeps another tool's skill instructions only for a local-only read", () => {
    mkdirSync(path.join(home, ".claude/skills/review"), { recursive: true });
    writeFileSync(
      path.join(home, ".claude/skills/review/SKILL.md"),
      "---\nname: review\ndescription: Review changes\n---\nRead the diff.",
    );
    const query = { provider: "claude", category: "skills" } as const;
    expect(nativeExtensionInventory(query, { home, env: {} }).entries[0].body).toBeUndefined();
    const local = nativeExtensionInventory({ ...query, localOnly: true }, { home, env: {} });
    expect(local.entries[0]).toMatchObject({ name: "review", description: "Review changes", body: "Read the diff.", status: "configured" });
    expect(local.entries[0].revision).toBeUndefined();
  });
  it("lists a local-only skill without its text when SKILL.md links to something other than Markdown, and bounds the text", () => {
    const secret = path.join(home, "private-key");
    writeFileSync(secret, "---\nname: linked\n---\nSECRET MATERIAL");
    mkdirSync(path.join(home, ".claude/skills/linked"), { recursive: true });
    symlinkSync(secret, path.join(home, ".claude/skills/linked/SKILL.md"));
    const notes = path.join(home, "dotfiles/notes");
    mkdirSync(notes, { recursive: true });
    writeFileSync(path.join(notes, "SKILL.md"), "---\nname: notes\n---\nTake notes.");
    symlinkSync(notes, path.join(home, ".claude/skills/notes"));
    mkdirSync(path.join(home, ".claude/skills/long"), { recursive: true });
    writeFileSync(path.join(home, ".claude/skills/long/SKILL.md"), `---\nname: long\n---\n${"x".repeat(70 * 1024)}`);
    mkdirSync(path.join(home, ".claude/skills/unclosed"), { recursive: true });
    writeFileSync(path.join(home, ".claude/skills/unclosed/SKILL.md"), "---\nname: unclosed\nBody");
    const local = nativeExtensionInventory({ provider: "claude", category: "skills", localOnly: true }, { home, env: {} });
    const byName = new Map(local.entries.map((entry) => [entry.name, entry]));
    expect(byName.get("linked")?.body).toBeUndefined();
    expect(JSON.stringify(local)).not.toContain("SECRET MATERIAL");
    expect(byName.get("notes")?.body).toBe("Take notes.");
    expect(byName.get("long")?.body).toBeUndefined();
    // Other tools' files are listed as before; only Zeros skills carry warnings.
    expect(byName.get("unclosed")).toMatchObject({ status: "configured", description: "" });
    expect(byName.get("unclosed")?.warning).toBeUndefined();
  });
});
