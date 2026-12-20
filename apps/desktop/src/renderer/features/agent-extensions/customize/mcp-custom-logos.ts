// ──────────────────────────────────────────────────────────
// Customize: the logos people chose for their MCP servers, for the chat
// ──────────────────────────────────────────────────────────
//
// Customize lists each server with the logo chosen for it (Cust-MCP-Add-flows
// #2, "You can change it."). The chat knows a server only by its name (and a
// cloud chat by its row), so Customize and the cloud chat's Tools list keep
// the chosen logos here, on this device, by where the servers live ("local"
// This computer, "repo:<root>" for a repository on this computer, "org:<id>"
// for an organization's Myself and shared servers) and lowercase name. A
// name two places give different logos is ambiguous and keeps the logo Zeros
// finds. Only small PNG data URLs are kept (isMcpCustomLogo).

import { isMcpCustomLogo } from "../../../../../shared/mcp-custom-logo";
import { getSetting, setSetting } from "../../../platform/settings";

export const MCP_CUSTOM_LOGOS_KEY = "customize:mcp-custom-logos";
/** The most logos kept across every place, and their total size. */
export const MCP_CUSTOM_LOGOS_MAX_ENTRIES = 64;
const MAX_TOTAL = 512 * 1024;

type Places = Map<string, Map<string, string>>;

export class McpCustomLogoStore {
  private places: Places | null = null;
  private readonly listeners = new Set<() => void>();
  private version = 0;

  constructor(private readonly storageKey = MCP_CUSTOM_LOGOS_KEY) {}

  private read(): Places {
    if (this.places) return this.places;
    const raw = getSetting<unknown>(this.storageKey, null);
    const stored = raw && typeof raw === "object" && (raw as { v?: unknown }).v === 1 ? (raw as { places?: unknown }).places : null;
    const places: Places = new Map();
    if (stored && typeof stored === "object") {
      for (const [place, names] of Object.entries(stored as Record<string, unknown>)) {
        if (!names || typeof names !== "object") continue;
        const kept = new Map(Object.entries(names as Record<string, unknown>).flatMap(([name, logo]) => isMcpCustomLogo(logo) ? [[name, logo] as const] : []));
        if (kept.size) places.set(place, kept);
      }
    }
    this.places = places;
    return places;
  }

  /** Replaces what one place's servers show with `servers` (those without a chosen logo are left out). */
  remember(place: string, servers: readonly { name: string; logo?: string | null | undefined }[]): void {
    const places = this.read();
    const next = new Map<string, string>();
    for (const server of servers) {
      const name = server.name.trim().toLowerCase();
      if (name && isMcpCustomLogo(server.logo)) next.set(name, server.logo);
    }
    const previous = places.get(place);
    if (previous && previous.size === next.size && [...next].every(([name, logo]) => previous.get(name) === logo)) return;
    if (!previous && !next.size) return;
    places.delete(place);
    if (next.size) places.set(place, next);
    // Bounded: the place written last is kept; older places lose names first.
    let count = 0, total = 0;
    for (const [other, names] of [...places].reverse()) {
      for (const [name, logo] of [...names]) {
        if (count >= MCP_CUSTOM_LOGOS_MAX_ENTRIES || total + logo.length > MAX_TOTAL) names.delete(name);
        else { count++; total += logo.length; }
      }
      if (!names.size) places.delete(other);
    }
    setSetting(this.storageKey, { v: 1, places: Object.fromEntries([...places].map(([key, names]) => [key, Object.fromEntries(names)])) });
    this.version++;
    for (const listener of this.listeners) listener();
  }

  /** The chosen logo for a server by its name, in `places` (every place when
   * omitted); null when none chose one or places disagree. */
  forName(name: string, places?: readonly string[]): string | null {
    const wanted = name.trim().toLowerCase();
    if (!wanted) return null;
    const found = new Set<string>();
    for (const [place, names] of this.read()) {
      if (places && !places.includes(place)) continue;
      const logo = names.get(wanted);
      if (logo) found.add(logo);
    }
    return found.size === 1 ? [...found][0]! : null;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /** Changes whenever a remembered logo does, for useSyncExternalStore. */
  snapshot = (): number => this.version;

  /** Test seam: forget the in-memory copy so the next read loads storage. */
  reload(): void {
    this.places = null;
  }
}

export const mcpCustomLogos = new McpCustomLogoStore();

/** Where an organization's Myself and shared servers are remembered. */
export const mcpOrganizationLogoPlace = (organizationId: string) => `org:${organizationId}`;
/** Where a repository's own servers on this computer are remembered. */
export const mcpRepositoryLogoPlace = (repoRoot: string) => `repo:${repoRoot}`;
export const MCP_THIS_COMPUTER_LOGO_PLACE = "local";
