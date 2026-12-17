// The logo beside an MCP server's name: the logo chosen for it, else the
// cached product logo, else a letter tile. It renders from the device cache
// synchronously, so opening the page or a drawer never shows a placeholder first.

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";

import { cn } from "../../../shared/ui/cn";
import { isMcpCustomLogo } from "../../../../../shared/mcp-custom-logo";
import { loadToolArtworkImage } from "../../../platform/native-app-artwork";
import type { McpServerIconWire } from "../../../platform/bridge/workspace-bridge";
import type { RawServer } from "../mcp-server-model";
import { mcpLogoCandidates, mcpLogoIdentity, type McpLogoIdentity } from "./mcp-logo-catalog";
import { candidateHash, compactMcpLogo, mcpLogoStore, type McpLogoDeps, type McpLogoStore, type McpLogoTarget } from "./mcp-logo-cache";

const SIZE = {
  row: "size-5 rounded-sm text-2xxs",
  header: "size-4 rounded-sm text-2xxs",
  /** A list row's 28px tile (Set-Prop-customize-mcp): the logo sits inside at 16px. */
  tile: "size-7 rounded-md text-3xxs",
} as const;

/** `custom`: the logo chosen for the server (Cust-MCP-Add-flows #2), shown
 * in place of the one found; anything but a small PNG data URL is ignored. */
export function McpLogo({ server, size = "row", store = mcpLogoStore, custom }: { server: RawServer; size?: keyof typeof SIZE; store?: McpLogoStore; custom?: string | null | undefined }) {
  const identity = useMemo(() => mcpLogoIdentity(server), [server]);
  const subscribe = useCallback((listener: () => void) => store.subscribe(identity.key, listener), [store, identity.key]);
  const read = useCallback(() => store.get(identity.key), [store, identity.key]);
  const found = useSyncExternalStore(subscribe, read, read);
  const src = isMcpCustomLogo(custom) ? custom : found;
  if (src && size === "tile") {
    return (
      <span aria-hidden="true" data-mcp-logo-tile="" className={cn("bg-selected-bg flex shrink-0 items-center justify-center", SIZE.tile)}>
        <img src={src} alt="" draggable={false} decoding="sync" className="size-4 object-contain" />
      </span>
    );
  }
  if (src) {
    return <img src={src} alt="" aria-hidden="true" draggable={false} decoding="sync" className={cn("shrink-0 object-contain", SIZE[size])} />;
  }
  return (
    <span aria-hidden="true" data-mcp-letter-tile="" className={cn("bg-selected-bg text-fg1 flex shrink-0 items-center justify-center leading-none font-medium select-none", SIZE[size])}>
      {identity.letter}
    </span>
  );
}

export interface McpLogoSource {
  server: RawServer;
  /** Icons the server reported when it connected, if known. */
  icons?: readonly McpServerIconWire[];
  /** Whether reading reported icons, if this server can report any, has finished. */
  iconsSettled: boolean;
  /** That read failed: the other candidates are tried and a cached logo stays. */
  iconsFailed?: boolean;
  /** Whether the server's own host may be contacted for its favicon. */
  fetchHost: boolean;
}

/** One target per identity. Icons any of its servers reported are tried
 * after the catalog and before the host's favicon. */
export function mcpLogoTargets(sources: readonly McpLogoSource[]): McpLogoTarget[] {
  const byKey = new Map<string, { identity: McpLogoIdentity; icons: McpServerIconWire[]; fetchHost: boolean; settled: boolean; failed: boolean }>();
  for (const source of sources) {
    const identity = mcpLogoIdentity(source.server);
    if (!identity.key) continue;
    const current = byKey.get(identity.key) ?? { identity, icons: [], fetchHost: false, settled: true, failed: false };
    current.icons.push(...(source.icons ?? []));
    current.fetchHost ||= source.fetchHost;
    current.settled &&= source.iconsSettled;
    current.failed ||= source.iconsFailed === true;
    byKey.set(identity.key, current);
  }
  return [...byKey].flatMap(([key, value]) => {
    if (!value.settled) return [];
    const candidates = mcpLogoCandidates(value.identity, value);
    return candidates.length ? [{ key, candidates, ...(value.failed ? { keepCached: true } : {}) }] : [];
  });
}

const DEFAULT_DEPS: McpLogoDeps = { load: loadToolArtworkImage, compact: compactMcpLogo, now: () => Date.now() };

/** Resolves due logos quietly while the page is active and online. */
export function useMcpLogoRefresh(sources: readonly McpLogoSource[], input: { active: boolean; online: boolean; store?: McpLogoStore; deps?: McpLogoDeps }) {
  const { active, online, store = mcpLogoStore, deps: baseDeps = DEFAULT_DEPS } = input;
  // Work already queued stops before its next fetch once the page is left.
  const live = useRef(false);
  useEffect(() => {
    live.current = active && online;
    return () => { live.current = false; };
  }, [active, online]);
  const deps = useMemo<McpLogoDeps>(() => ({ ...baseDeps, active: () => live.current }), [baseDeps]);
  const targets = useMemo(() => mcpLogoTargets(sources), [sources]);
  // keepCached is part of it: losing it makes an expired logo due again.
  const signature = useMemo(() => targets.map((target) => `${target.key}=${target.keepCached ? "keep:" : ""}${target.candidates.map(candidateHash).join(",")}`).join("|"), [targets]);
  useEffect(() => {
    if (!active || !online) return;
    const now = deps.now();
    for (const target of targets) if (store.needsCheck(target, now)) void store.resolve(target, deps).catch(() => {});
  }, [signature, active, online, store, deps]); // eslint-disable-line react-hooks/exhaustive-deps
}
