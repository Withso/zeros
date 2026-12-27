// Development-only fixture transport. No native config, account, or filesystem
// is read or written. The page, scope picker, editors, and cache are production.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { CustomizePage } from "../features/agent-extensions/customize-page";
import {
  AuthContext,
  type AuthContextValue,
} from "../features/auth/auth-context";
import { BridgeProvider } from "../platform/bridge/use-bridge";
import { RuntimeClient } from "../platform/bridge/ws-client";
import type { BridgeMessage } from "../platform/bridge/messages";
import type { ExtensionEntry } from "@zeros/protocol/agent-extensions";
import { TooltipProvider } from "../shared/ui/primitives/tooltip";
import { getSetting, setSetting } from "../platform/settings";
import { upsertProject } from "../state/projects-store";
import { Toaster } from "../shared/ui/primitives/elements/toast";

declare global {
  interface Window {
    mcpFormFixture: { failSave: boolean; failProbe: boolean; requiresAuth?: boolean; authorizations: string[]; holdProbe?: boolean; releaseProbe?: () => void; toolNames: string[]; gatewayToolNames?: string[]; probeCount: number; saveCount: number; setSurfaceActive?: (active: boolean) => void };
  }
}
window.mcpFormFixture = { failSave: false, failProbe: false, authorizations: [], toolNames: ["read_file", "search", "delete_file"], probeCount: 0, saveCount: 0 };
const connectedServers = new Set<string>();

if (!getSetting("customize:selection", null))
  setSetting("customize:selection", { category: "skills", provider: "zeros" });
// Serial browser smoke shares an origin across fixtures. Establish this
// fixture's catalog, including its backup, before adding its two projects.
setSetting("projects-v1", []);
setSetting("projects-v1-backup", []);
const redesignFixture = new URLSearchParams(location.search).get("servers") === "redesign";
// The redesign's Repo A is a checkout of the organization's acme/app (D84).
upsertProject({ repoRoot: "/fixture/repo-a", name: "Repo A", ...(redesignFixture ? { originUrl: "https://github.com/acme/app.git" } : {}) });
upsertProject({ repoRoot: "/fixture/repo-b", name: "Repo B" });
const libraries = new Map<string, ExtensionEntry[]>();
// `?servers=redesign` also seeds the Skills tab: a skill, one whose front matter isn't closed,
// one the engine can't read, the built-in skills and another tool's skill on disk.
if (redesignFixture)
  libraries.set("user", [
    { id: "review-changes", name: "review-changes", description: "Review changed code for correctness", body: "Inspect the diff and check behavior.",
      revision: "r1", sourcePath: "/Users/fixture/.zeros/skills/review-changes/SKILL.md", status: "available" },
    { id: "release-notes", name: "release-notes", description: "", body: "---\nname: release-notes\ndescription: Draft release notes\n\nSummarize merged pull requests.",
      revision: "rb", sourcePath: "/Users/fixture/.zeros/skills/release-notes/SKILL.md", status: "available", warning: "Line 1: Front matter isn’t closed." },
    { id: "changelog", name: "changelog", description: "", sourcePath: "/Users/fixture/.zeros/skills/changelog/SKILL.md", status: "invalid", statusDetail: "SKILL.md can’t be read." },
  ]);
// Repo A's own .zeros/skills: one that overrides yours there, one of its own.
if (redesignFixture)
  libraries.set("/fixture/repo-a", [
    { id: "review-changes", name: "review-changes", description: "Review changes the Repo A way", body: "Follow CONTRIBUTING.md.",
      revision: "ra1", sourcePath: "/fixture/repo-a/.zeros/skills/review-changes/SKILL.md", status: "available" },
    { id: "review-ui", name: "review-ui", description: "Review a UI change", body: "Check the frames.",
      revision: "ra2", sourcePath: "/fixture/repo-a/.zeros/skills/review-ui/SKILL.md", status: "available" },
  ]);
const builtinSkills: ExtensionEntry[] = redesignFixture ? [
  { id: "builtin:zeros-design", name: "zeros-design", description: "Author and verify Zeros Design frames.", body: "# Zeros Design\n\nRead rules.md first.",
    sourcePath: "/Applications/Zeros.app/Contents/Resources/zeros-design-skill/skills/zeros-design/SKILL.md", sourceId: "builtin", readOnly: true, status: "available" },
  { id: "builtin:zeros-local-cli", name: "zeros-local-cli", description: "Start and coordinate other agents with zeros local.", body: "# Zeros Local CLI",
    sourcePath: "/Applications/Zeros.app/Contents/Resources/zeros-local-cli-skill/skills/zeros-local-cli/SKILL.md", sourceId: "builtin", readOnly: true, status: "available" },
] : [];
let skillRevision = 0;
(window as unknown as { skillsFixture: { touch: (name: string) => void } }).skillsFixture = {
  // An edit made outside Zeros: the file's revision moves.
  touch: (name) => libraries.set("user", (libraries.get("user") ?? []).map((skill) => skill.id === name
    ? { ...skill, body: `${skill.body ?? ""}\nEdited elsewhere.`, revision: `disk-${++skillRevision}` } : skill)),
};
const gatewayServers = [
  { name: "gateway-error", transport: "sse", url: "https://reports.example/events", auth: "oauth" },
  ...(new URLSearchParams(location.search).get("gatewayServers") === "multiple"
    ? [{ name: "gateway-second", transport: "http", url: "https://second.example/mcp", auth: "oauth" }]
    : []),
];
// `?servers=redesign` lists enough servers of each transport for the drawer
// smoke to scroll the list and swap between rows.
const redesignServers = [
  { name: "docs", transport: "http", url: "https://docs.example/mcp" },
  { name: "filesystem", command: "npx", args: ["fixture-files", "--root", "."] },
  ...Array.from({ length: 10 }, (_, index) => ({ name: `tools-${index + 1}`, transport: "http", url: `https://tools-${index + 1}.example/mcp` })),
];
// `?servers=empty` is a first run: nothing added, four servers in other tools.
const serversFixture = new URLSearchParams(location.search).get("servers");
const settings = new Map<string, Record<string, unknown>>([
  ["user", { mcp: { servers: serversFixture === "redesign" ? [...gatewayServers, ...redesignServers] : serversFixture === "empty" ? [] : gatewayServers } }],
]);
// `?gateway=down`: this computer's tool gateway couldn't start.
const gatewayDown = new URLSearchParams(location.search).get("gateway") === "down";
const gatewayState = new URLSearchParams(location.search).get("gatewayState") === "needs-auth"
  ? "needs-auth" : "error";
const inventoryProviders: string[] = [];
Object.defineProperty(RuntimeClient.prototype, "status", {
  configurable: true,
  get: () => "connected",
});
RuntimeClient.prototype.connect = () => Promise.resolve();
RuntimeClient.prototype.request = async function <
  T extends BridgeMessage = BridgeMessage,
>(message: Partial<BridgeMessage> & { type: string }): Promise<T> {
  const request = message as {
    op?: string;
    params?: Record<string, unknown>;
    requestId?: string;
  };
  const params = request.params ?? {};
  const scope = String(params.repoRoot ?? "user");
  let result: unknown = {};
  if (request.op === "settings.resolve")
    result = { effective: {}, sources: {}, warnings: [] };
  if (request.op === "settings.read")
    result = {
      layer: params.layer,
      doc: settings.get(scope) ?? {},
      text: "",
      exists: settings.has(scope),
      path: `${scope}/.zeros/settings.local.toml`,
    };
  if (request.op === "settings.write") {
    const doc = { ...settings.get(scope), ...(params.patch as Record<string, unknown>) };
    settings.set(scope, doc);
    result = { layer: params.layer, path: `${scope}/.zeros/settings.local.toml`, doc, warnings: [] };
    document.getElementById("last-write")!.textContent = JSON.stringify(params);
  }
  if (request.op === "mcp.saveServer" || request.op === "mcp.deleteServer") {
    if (window.mcpFormFixture.failSave) throw new Error("MCP secrets could not be saved securely. Try again.");
    const current = settings.get(scope) ?? {};
    const servers = ((current.mcp as { servers?: Record<string, unknown>[] } | undefined)?.servers ?? []);
    const previous = params.previous as Record<string, unknown> | null;
    const index = previous ? servers.findIndex(row => previous.credential_id ? row.credential_id === previous.credential_id : row.name === previous.name) : -1;
    const server = params.server as Record<string, unknown>;
    const next = request.op === "mcp.deleteServer" ? servers.filter((_, offset) => offset !== index)
      : index < 0 ? [...servers, server] : servers.map((row, offset) => offset === index ? server : row);
    const doc = { ...current, mcp: { servers: next } };
    settings.set(scope, doc);
    result = { layer: params.layer, path: `${scope}/.zeros/settings.local.toml`, doc, warnings: [] };
    window.mcpFormFixture.saveCount++;
    // This output models ordinary configuration, never the private secret pipe.
    document.getElementById("last-write")!.textContent = JSON.stringify({ layer: params.layer, repoRoot: params.repoRoot, server });
  }
  if (request.op === "mcp.probe") {
    window.mcpFormFixture.probeCount++;
    if (window.mcpFormFixture.failProbe) throw new Error("Fixture connection unavailable");
    const server = params.server as Record<string, unknown>;
    const needsAuth = (server.auth === "oauth" || window.mcpFormFixture.requiresAuth) && !connectedServers.has(String(server.name));
    result = { status: needsAuth ? "needs-auth" : "connected", toolCount: needsAuth ? 0 : window.mcpFormFixture.toolNames.length,
      ...(!needsAuth ? { tools: [...window.mcpFormFixture.toolNames] } : {}),
      stages: [{ stage: "validation", status: "passed" }, { stage: "transport", status: "passed" },
        { stage: "initialize", status: needsAuth ? "needs-auth" : "passed" }, { stage: "tools", status: needsAuth ? "needs-auth" : "passed" }] };
    if (window.mcpFormFixture.holdProbe) await new Promise<void>(resolve => { window.mcpFormFixture.releaseProbe = resolve; });
  }
  if (request.op === "mcp.gateway.authorize") {
    window.mcpFormFixture.authorizations.push(String(params.server));
    connectedServers.add(String(params.server));
    result = { status: { name: params.server, state: "connected", toolCount: window.mcpFormFixture.gatewayToolNames?.length ?? 3 } };
  }
  if (request.op === "mcp.resolveComposed") result = { servers: [], warnings: [] };
  // Other tools' configs: one server not yet on this computer (D1).
  if (request.op === "mcp.scanNative") result = { sources: serversFixture === "redesign"
    ? [{ source: "cursor", label: "Cursor", path: "~/.cursor/mcp.json", exists: true, servers: [{ name: "linear", transport: "http", url: "https://mcp.linear.example/mcp" }] }]
    : serversFixture === "empty" ? [
      { source: "cursor", label: "Cursor", path: "~/.cursor/mcp.json", exists: true, servers: [
        { name: "figma", transport: "http", url: "https://mcp.figma.example/mcp" }, { name: "postgres", command: "npx", args: ["pg-mcp"] }] },
      { source: "claude-code", label: "Claude Code", path: "~/.claude.json", exists: true, servers: [
        { name: "sentry", transport: "http", url: "https://mcp.sentry.example/mcp" }, { name: "context7", command: "npx", args: ["context7-mcp"] }] },
    ] : [] };
  if (request.op === "mcp.gateway.disconnect") connectedServers.delete(String(params.server));
  if (request.op === "mcp.gateway.status" && gatewayDown) result = { running: false, error: "Gateway can't start", servers: [] };
  else if (request.op === "mcp.gateway.status") result = { running: true, error: null, servers: [...settings.values()].flatMap(doc => ((doc.mcp as { servers?: { name: string; url?: string; auth?: string }[] } | undefined)?.servers ?? []))
    .filter(server => server.auth === "oauth" || connectedServers.has(server.name)).map(({ name, url }) => ({ name, url, state: connectedServers.has(name) ? "connected" : gatewayState, toolCount: connectedServers.has(name) ? window.mcpFormFixture.gatewayToolNames?.length ?? 3 : 0,
      ...(connectedServers.has(name) && window.mcpFormFixture.gatewayToolNames ? { tools: [...window.mcpFormFixture.gatewayToolNames] } : {}), detail: "Connection unavailable (503)" })) };
  if (request.op === "extensions.list") {
    inventoryProviders.push(String(params.provider));
    document.getElementById("inventory-providers")!.textContent =
      JSON.stringify(inventoryProviders);
    result = {
      entries:
        params.provider === "zeros"
          ? [...(libraries.get(scope) ?? []), ...(params.category === "skills" ? builtinSkills : [])]
          : redesignFixture && params.category === "skills" && params.localOnly === true
            ? params.provider === "claude"
              ? [{ id: "/Users/fixture/.claude/skills/pdf-reader/SKILL.md", name: "pdf-reader", description: "Read and summarize PDF files", body: "Use pdftotext, then summarize.",
                  sourcePath: "/Users/fixture/.claude/skills/pdf-reader/SKILL.md", status: "configured" as const }]
              : []
          : params.provider === "codex" && params.category === "apps"
            ? [
                {
                  id: "cloud",
                  name: "Cloud notes",
                  description: "Account connector",
                  sourcePath: "Codex account",
                  status: "available",
                },
                {
                  id: "native-only",
                  name: "Native surface",
                  description: "Native feature",
                  sourcePath: "Codex account",
                  status: "unavailable",
                  statusDetail:
                    "No tools available in Zeros. Some features require the native app.",
                },
              ]
            : [
                {
                  id: "native",
                  name: `${String(params.provider)} fixture`,
                  description: "Native configuration",
                  sourcePath: `${scope}/.${String(params.provider)}/config`,
                  status: "configured",
                },
              ],
      warnings: [],
    };
  }
  if (request.op === "skills.saveZeros") {
    const current = (libraries.get(scope) ?? []).find((skill) => skill.id === params.name);
    if ((current?.revision ?? null) !== (params.expectedRevision ?? null))
      throw new Error("This skill changed or already exists. Refresh it before saving.");
    const entry: ExtensionEntry = {
      id: String(params.name),
      name: String(params.name),
      description: String(params.description),
      body: String(params.body),
      revision: `saved-${++skillRevision}`,
      sourcePath: `${scope}/.zeros/skills/${String(params.name)}/SKILL.md`,
      status: "available",
    };
    libraries.set(scope, [
      ...(libraries.get(scope) ?? []).filter((skill) => skill.id !== entry.id),
      entry,
    ]);
    result = entry;
    document.getElementById("last-write")!.textContent = JSON.stringify(params);
  }
  if (request.op === "skills.setZerosEnabled") {
    if (params.builtin) {
      for (const [index, entry] of builtinSkills.entries())
        if (entry.name === params.name) builtinSkills[index] = { ...entry, status: params.enabled ? "available" : "disabled" };
    } else
      libraries.set(
        scope,
        (libraries.get(scope) ?? []).map((entry) => entry.id === params.name
          ? { ...entry, status: params.enabled ? "available" as const : "disabled" as const } : entry),
      );
    result = { ok: true };
    document.getElementById("last-write")!.textContent = JSON.stringify(params);
  }
  if (request.op === "skills.setZerosUsedIn") {
    libraries.set("user", (libraries.get("user") ?? []).map((entry) => {
      if (entry.id !== params.name) return entry;
      const { usedIn: _usedIn, ...rest } = entry;
      return Array.isArray(params.repoRoots) ? { ...rest, usedIn: params.repoRoots as string[] } : rest;
    }));
    result = { ok: true };
    document.getElementById("last-write")!.textContent = JSON.stringify(params);
  }
  if (request.op === "skills.renameZeros") {
    const library = libraries.get(scope) ?? [];
    if (library.some((skill) => skill.id === params.newName)) throw new Error(`A skill named ${String(params.newName)} already exists.`);
    const current = library.find((skill) => skill.id === params.name);
    if (!current || current.revision !== params.expectedRevision) throw new Error("This skill changed. Refresh it before renaming it.");
    const entry: ExtensionEntry = { ...current, id: String(params.newName), name: String(params.newName), revision: `renamed-${++skillRevision}`,
      sourcePath: current.sourcePath.replace(`/${String(params.name)}/SKILL.md`, `/${String(params.newName)}/SKILL.md`) };
    libraries.set(scope, [...library.filter((skill) => skill.id !== params.name), entry]);
    result = entry;
    document.getElementById("last-write")!.textContent = JSON.stringify(params);
  }
  if (request.op === "skills.removeZeros") {
    libraries.set(
      scope,
      (libraries.get(scope) ?? []).filter((entry) => entry.id !== params.name),
    );
    result = { ok: true };
  }
  return {
    type: "WORKSPACE_RESPONSE",
    requestId: request.requestId ?? "fixture",
    result,
  } as T;
};
// `?account=signed-in` stands for a Zeros sign-in; the smoke supplies the
// account's organizations and control-plane replies.
const signedIn = new URLSearchParams(location.search).get("account") === "signed-in";
const signIns: string[] = [];
(window as unknown as { customizeSignIns: string[] }).customizeSignIns = signIns;
const auth: AuthContextValue = {
  status: signedIn ? "authenticated" : "unauthenticated",
  session: null,
  userId: null,
  email: null,
  startBrowserSignIn: async () => { signIns.push("browser"); return { ok: false }; },
  oauthError: null,
  clearOAuthError: () => {},
  cancelPendingOAuth: () => {},
  signOut: async () => {},
  signOutEverywhere: async () => {},
  accounts: [],
  refreshAccounts: async () => {},
  switchAccount: async () => "unavailable" as const,
  signOutAccount: async () => {},
};
function Harness() {
  const [surfaceActive, setSurfaceActive] = useState(true);
  window.mcpFormFixture.setSurfaceActive = setSurfaceActive;
  return (
  <AuthContext.Provider value={auth}>
    <TooltipProvider>
      <BridgeProvider>
        <main className="flex h-screen">
          {/* `?sidebar` narrows the page the way the app sidebar narrows the island. */}
          {new URLSearchParams(location.search).has("sidebar") ? <aside aria-hidden className="bg-nav-bg w-60 shrink-0" /> : null}
          <CustomizePage surfaceActive={surfaceActive} />
          <output id="last-write" hidden />
          <output id="inventory-providers" hidden />
          <Toaster />
        </main>
      </BridgeProvider>
    </TooltipProvider>
  </AuthContext.Provider>
  );
}
createRoot(document.getElementById("root")!).render(<Harness />);
