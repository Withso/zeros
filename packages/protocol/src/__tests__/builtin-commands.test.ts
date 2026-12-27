import { describe, expect, it } from "vitest";

import {
  bareInlineSlashCommand,
  composerCommandsFor,
  getBuiltinCommands,
  mergeCodexCommands,
  mergeCommands,
  slashCommandKind,
  slashCommandRunsOnPick,
  zerosRunsCommand,
} from "../builtin-commands";
import type { AvailableCommand } from "../agent-events";

const AGENTS = ["claude", "codex", "cursor"];

describe("getBuiltinCommands", () => {
  it("returns a non-empty list for every supported agent", () => {
    for (const id of AGENTS) {
      const list = getBuiltinCommands(id);
      expect(list.length, `${id} should have curated commands`).toBeGreaterThan(
        0,
      );
      for (const cmd of list) {
        expect(cmd.name).toBeTruthy();
        expect(typeof cmd.description).toBe("string");
      }
    }
  });

  it("has no duplicate command names within an agent", () => {
    for (const id of AGENTS) {
      const names = getBuiltinCommands(id).map((c) => c.name);
      expect(new Set(names).size, `${id} has duplicate command names`).toBe(
        names.length,
      );
    }
  });

  it("returns [] for unknown / null / undefined agent ids", () => {
    expect(getBuiltinCommands("nope")).toEqual([]);
    expect(getBuiltinCommands(null)).toEqual([]);
    expect(getBuiltinCommands(undefined)).toEqual([]);
  });

  it("returns fresh copies (callers cannot mutate the table)", () => {
    const a = getBuiltinCommands("claude");
    a[0].name = "MUTATED";
    const b = getBuiltinCommands("claude");
    expect(b[0].name).not.toBe("MUTATED");
  });
});

describe("mergeCommands", () => {
  it("dedupes by name with LATER lists winning, sorted alphabetically", () => {
    const a: AvailableCommand[] = [
      { name: "b", description: "from a" },
      { name: "a", description: "from a" },
    ];
    const b: AvailableCommand[] = [{ name: "a", description: "from b" }];
    const out = mergeCommands(a, b);
    expect(out.map((c) => c.name)).toEqual(["a", "b"]);
    expect(out.find((c) => c.name === "a")?.description).toBe("from b");
  });

  it("skips entries without a name and tolerates empty lists", () => {
    const out = mergeCommands(
      [
        { name: "", description: "blank" } as AvailableCommand,
        { name: "ok", description: "" },
      ],
      [],
    );
    expect(out.map((c) => c.name)).toEqual(["ok"]);
  });
});

describe("composerCommandsFor", () => {
  it("keeps both Codex sources in command-first order and keeps runtime skill precedence", () => {
    const localSkill = { name: "review-guide", kind: "skill", description: "Catalog skill" } as const;
    const runtimeSkill = { ...localSkill, description: "Runtime skill" };
    const prompt = { name: localSkill.name, kind: "command", description: "File prompt" } as const;
    const entries = composerCommandsFor("codex", mergeCodexCommands([localSkill], [runtimeSkill, prompt]));
    expect(entries.filter(({ name }) => name === prompt.name)).toEqual([prompt, runtimeSkill]);
  });

  it("keeps a Codex skill's description when it shadows a curated inline command", () => {
    const skill = { name: "model", kind: "skill", description: "Model documentation skill" } as const;
    expect(composerCommandsFor("codex", [skill]).filter(({ name }) => name === skill.name)).toEqual([skill]);
  });

  it("unions curated built-ins with discovered (discovered wins on clash for non-inline)", () => {
    const discovered: AvailableCommand[] = [
      { name: "review", description: "DISCOVERED override" },
      { name: "my-custom", description: "user command" },
    ];
    const out = composerCommandsFor("claude", discovered);
    expect(out.find((c) => c.name === "review")?.description).toBe(
      "DISCOVERED override",
    );
    expect(out.some((c) => c.name === "my-custom")).toBe(true);
    expect(out.some((c) => c.name === "init")).toBe(true);
  });

  it("keeps Zeros' curated description for INLINE commands (Zeros owns the behavior)", () => {
    const discovered: AvailableCommand[] = [
      { name: "clear", description: "CLI: clears the transcript" },
      { name: "compact", description: "CLI: compacts" },
    ];
    const out = composerCommandsFor("claude", discovered);
    expect(out.find((c) => c.name === "clear")?.description).toContain(
      "reopen the chat to resume",
    );
    expect(out.find((c) => c.name === "compact")?.description).toBe(
      "Summarize the conversation to free up context",
    );
  });

  it("falls back to the curated floor when nothing is discovered (new-chat)", () => {
    const out = composerCommandsFor("codex", []);
    expect(out.some((c) => c.name === "compact")).toBe(true);
  });

  it("is never empty for a known agent (so typing / always opens)", () => {
    for (const id of AGENTS) {
      expect(composerCommandsFor(id, []).length).toBeGreaterThan(0);
    }
  });

  it("returns discovered-only for an unknown agent", () => {
    const out = composerCommandsFor(null, [{ name: "x", description: "" }]);
    expect(out.map((c) => c.name)).toEqual(["x"]);
  });

  it("dropped /cost from the Claude curated list (user: there is no /cost)", () => {
    expect(getBuiltinCommands("claude").some((c) => c.name === "cost")).toBe(
      false,
    );
  });
});

describe("slashCommandKind (Claude command behavior)", () => {
  it("classifies the inline actions", () => {
    for (const name of ["plan", "fast", "ultracode", "add-dir", "compact"]) {
      expect(slashCommandKind("claude", name)).toBe("inline");
    }
  });
  it("classifies interactive TUI commands as terminal", () => {
    for (const name of ["mcp", "agents", "login", "permissions"]) {
      expect(slashCommandKind("claude", name)).toBe("terminal");
    }
  });
  it("defaults everything else (and custom commands) to text", () => {
    for (const name of [
      "review",
      "init",
      "context",
      "mcp-status",
      "my-custom",
    ]) {
      expect(slashCommandKind("claude", name)).toBe("text");
    }
  });
  it("classifies /clear as inline (close-and-new-chat)", () => {
    expect(slashCommandKind("claude", "clear")).toBe("inline");
  });
  it("/model is NOT inline yet (falls through to text)", () => {
    expect(slashCommandKind("claude", "model")).toBe("text");
  });
  it("codex: only supported commands appear, with model and MCP routing inline", () => {
    expect(composerCommandsFor("codex").map(command => command.name)).toEqual(["compact", "goal", "mcp", "model", "review", "visualize"]);
    expect(slashCommandKind("codex", "compact")).toBe("inline");
    expect(slashCommandKind("openai-codex", "compact")).toBe("inline");
    expect(slashCommandKind("codex", "goal")).toBe("inline");
    expect(
      getBuiltinCommands("codex").some((item) => item.name === "goal"),
    ).toBe(true);
    for (const name of ["mcp", "model"]) {
      expect(slashCommandKind("codex", name)).toBe("inline");
      expect(bareInlineSlashCommand("codex", `/${name}`, false)).toBe(name);
    }
    for (const name of ["plan", "clear", "my-custom"]) {
      expect(slashCommandKind("codex", name)).toBe("text");
    }
  });
  it("Cursor /compact invokes native summarization; other commands retain their behavior", () => {
    expect(slashCommandKind("cursor", "compact")).toBe("inline");
    expect(getBuiltinCommands("cursor").some(command => command.name === "compact")).toBe(true);
    expect(bareInlineSlashCommand("cursor", "/compact", false)).toBe("compact");
    expect(bareInlineSlashCommand("cursor", "/compact", true)).toBeNull();
    expect(bareInlineSlashCommand("cursor", "/compact keep this", false)).toBeNull();
    expect(slashCommandKind("cursor", "plan")).toBe("text");
  });
  it("unknown agents retain text commands", () => {
    for (const id of ["unknown", null]) {
      expect(slashCommandKind(id, "plan")).toBe("text");
      expect(slashCommandKind(id, "compact")).toBe("text");
    }
  });
});

describe("bareInlineSlashCommand", () => {
  it("routes only a bare attachment-free Codex /goal inline", () => {
    expect(bareInlineSlashCommand("codex", "/goal", false)).toBe("goal");
    expect(bareInlineSlashCommand("codex", "  /goal  ", false)).toBe("goal");
    expect(bareInlineSlashCommand("codex", "/goal ship it", false)).toBeNull();
    expect(bareInlineSlashCommand("codex", "/goal", true)).toBeNull();
  });

  it("does not consume provider text commands", () => {
    expect(bareInlineSlashCommand("codex", "/review", false)).toBeNull();
    expect(bareInlineSlashCommand("cursor", "/goal", false)).toBeNull();
  });
});

describe("slashCommandRunsOnPick", () => {
  it("inserts /clear and /compact so a mis-pick cannot clear or compact the chat", () => {
    expect(slashCommandRunsOnPick("clear")).toBe(false);
    expect(slashCommandRunsOnPick("compact")).toBe(false);
    // The inserted text is still the bare command Enter runs inline.
    expect(bareInlineSlashCommand("claude", "/clear ", false)).toBe("clear");
    expect(bareInlineSlashCommand("claude", "/compact ", false)).toBe("compact");
    expect(bareInlineSlashCommand("codex", "/compact ", false)).toBe("compact");
    expect(bareInlineSlashCommand("cursor", "/compact ", false)).toBe("compact");
  });

  it("keeps instant toggles and other inline actions running on pick", () => {
    for (const name of ["plan", "fast", "ultracode", "add-dir", "goal", "mcp", "model", "login"]) {
      expect(slashCommandRunsOnPick(name), name).toBe(true);
    }
  });
});

describe("/restart", () => {
  const offered = composerCommandsFor("claude");

  it("is listed in order for Claude, and for no agent that has no such command", () => {
    const names = offered.map((c) => c.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    expect(offered.find((c) => c.name === "restart")).toMatchObject({
      description: "Restart Claude and resume this conversation",
      kind: "command",
    });
    for (const id of ["codex", "cursor", "opencode", null]) {
      expect(composerCommandsFor(id).some((c) => c.name === "restart"), String(id)).toBe(false);
      expect(bareInlineSlashCommand(id, "/restart", false, composerCommandsFor(id))).toBeNull();
    }
  });

  it("is inserted by a pick and runs only bare, where it is offered", () => {
    expect(slashCommandRunsOnPick("restart")).toBe(false);
    expect(bareInlineSlashCommand("claude", "/restart ", false, offered)).toBe("restart");
    expect(bareInlineSlashCommand("claude", "/restart now please", false, offered)).toBeNull();
    expect(bareInlineSlashCommand("claude", "/restart", true, offered)).toBeNull();
    expect(bareInlineSlashCommand("claude", "/restart", false)).toBeNull();
  });

  it.each(["command", "skill"] as const)("gives way to a %s the person named restart", (kind) => {
    const own: AvailableCommand = { name: "restart", description: "Restart the dev server", kind };
    const commands = composerCommandsFor("claude", [own]);
    expect(commands.filter((c) => c.name === "restart")).toEqual([own]);
    expect(zerosRunsCommand(commands, "restart")).toBe(false);
    expect(bareInlineSlashCommand("claude", "/restart", false, commands)).toBeNull();
  });
});

describe("kind discriminator (command vs skill)", () => {
  it('stamps every curated built-in as kind:"command"', () => {
    for (const id of AGENTS) {
      for (const cmd of getBuiltinCommands(id)) {
        expect(cmd.kind, `${id}/${cmd.name}`).toBe("command");
      }
    }
  });

  it("mergeCommands preserves kind, and the winner's kind survives a clash", () => {
    const skills: AvailableCommand[] = [
      { name: "wrangler", description: "skill", kind: "skill" },
      { name: "shared", description: "as skill", kind: "skill" },
    ];
    const commands: AvailableCommand[] = [
      { name: "review", description: "cmd", kind: "command" },
      { name: "shared", description: "as command", kind: "command" },
    ];
    const out = mergeCommands(skills, commands);
    expect(out.find((c) => c.name === "wrangler")?.kind).toBe("skill");
    expect(out.find((c) => c.name === "review")?.kind).toBe("command");
    expect(out.find((c) => c.name === "shared")?.kind).toBe("command");
  });

  it("composerCommandsFor keeps the floor as commands and discovered skills as skills", () => {
    const out = composerCommandsFor("claude", [
      {
        name: "wrangler",
        description: "Cloudflare Workers CLI",
        kind: "skill",
      },
    ]);
    expect(out.find((c) => c.name === "wrangler")?.kind).toBe("skill");
    expect(out.find((c) => c.name === "init")?.kind).toBe("command");
  });
});
