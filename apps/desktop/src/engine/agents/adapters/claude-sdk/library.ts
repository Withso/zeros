// What a public package has in place of Claude's library, which it may not pass on: the two things of it that Zeros uses
// while running (scripts/packages/claude-library.mjs puts this file where the library is imported). The library itself
// comes from npm (engine/host/claude-library.ts). Every other package and the app still hold the library.
type Library = typeof import("@anthropic-ai/claude-agent-sdk");

let loaded: Pick<Library, "query"> | null = null;
export function setClaudeLibrary(library: Pick<Library, "query">): void { loaded = library; }

export const query: Library["query"] = input => {
  if (!loaded) throw new Error("Claude's library isn't loaded.");
  return loaded.query(input);
};
/** Old chats name the tool so, also where the library was never loaded. A test compares it with the library's own list. */
export const LEGACY_TOOL_NAME_ALIASES = { Task: "Agent" } as const;
