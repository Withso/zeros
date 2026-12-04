// Sample data the Playground's app fixture answers engine requests with.
// Everything here is synthetic: names, paths and URLs are examples.
type Request = { op: string; params?: Record<string, unknown> };

export const MCP_SERVERS = [
  { name: "linear", transport: "http", url: "https://mcp.linear.example/sse", auth: "oauth" },
  { name: "github", transport: "stdio", command: "npx", args: ["-y", "@example/github-mcp"] },
  { name: "postgres", transport: "stdio", command: "uvx", args: ["mcp-postgres", "--readonly"] },
];

export const SKILLS = [
  { id: "release-notes", name: "release-notes", description: "Draft release notes from merged PRs",
    sourcePath: "~/.zeros/skills/release-notes/SKILL.md", status: "available", revision: "1", body: "" },
  { id: "design-review", name: "design-review", description: "Review a UI change against the visual language",
    sourcePath: "~/.zeros/skills/design-review/SKILL.md", status: "available", revision: "1", body: "" },
  { id: "db-migrations", name: "db-migrations", description: "Write forward-only migrations",
    sourcePath: "~/.zeros/skills/db-migrations/SKILL.md", status: "available", revision: "1", body: "" },
];

/** Returns a response for requests the Playground owns, or undefined. */
export async function respondFromScenario(request: Request): Promise<unknown> {
  const scope = String(request.params?.repoRoot ?? "user");
  switch (request.op) {
    case "settings.read":
      return { layer: request.params?.layer, doc: scope === "user" ? { mcp: { servers: MCP_SERVERS } } : {},
        text: "", exists: true, path: `${scope}/.zeros/settings.toml` };
    case "settings.resolve":
      return { effective: { mcp: { servers: MCP_SERVERS } }, sources: {}, warnings: [] };
    case "mcp.resolveComposed":
      return { servers: [], warnings: [] };
    case "mcp.gateway.status":
      return { running: true, error: null, servers: [
        { name: "linear", url: MCP_SERVERS[0].url, state: "connected", toolCount: 24 },
      ] };
    case "extensions.list":
      return { entries: request.params?.provider === "zeros" && request.params?.category !== "apps" ? SKILLS : [], warnings: [] };
    default:
      return undefined;
  }
}
