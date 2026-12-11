import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { cn } from "../../../shared/ui/cn";
import { Tabs, TabsList, TabsTrigger } from "../../../shared/ui/primitives/tabs";
import { ListRow } from "../../../shared/ui/primitives/list-row";
import { MessageRow } from "../../../shared/ui/primitives/message-row";
import { SkeletonLine } from "../../../shared/ui/primitives/skeleton";
import {
  SideDrawer,
  SideDrawerBody,
  SideDrawerHeader,
  sideDrawerMode,
} from "../../../shared/ui/primitives/side-drawer";
import { useElementWidth } from "../../../shared/ui/use-element-width";
import { useScrollMemoryRef } from "../../../shell/scroll-memory";
import { getSetting, setSetting } from "../../../platform/settings";
import type { GatewayBackendStatusWire } from "../../../platform/bridge/workspace-bridge";
import { useSettingsLayer } from "../../settings/use-settings";
import { SettingsGroup, SettingsList } from "../../settings/settings-ui";
import { CUSTOMIZE_CATEGORIES, decodeCustomizeSelection, type CustomizeCategory } from "../customize-model";
import { CustomizeExtensionsSection } from "../customize-extensions";
import { prefetchExtensions } from "../extensions-cache";
import { layerLabel, rawFromComposed, useMcpComposedRead, useMcpGatewayStatusRead } from "../customize-mcp";
import { mcpConnectionView, type McpConnectionView } from "../mcp-connection-view";
import { asString, readRawServers, type RawServer } from "../mcp-server-model";
import { mcpRowIds, mcpServerMetadata } from "./mcp-drawer-model";

const CATEGORY_LABELS: Record<CustomizeCategory, string> = { mcp: "MCP servers", skills: "Skills" };
const SELECTION_SETTING_KEY = "customize:selection";
const USER_SKILLS_QUERY = { category: "skills", provider: "zeros" } as const;

const TONE_TEXT: Record<McpConnectionView["tone"], string> = {
  neutral: "text-fg3",
  success: "text-fg3",
  warning: "text-yellow-text",
  error: "text-red-text",
};
const DRAWER_STATUS_TEXT: Record<McpConnectionView["tone"], string> = { ...TONE_TEXT, neutral: "text-fg1", success: "text-fg1" };

interface McpRowModel {
  id: string;
  server: RawServer;
  source: string;
  view: McpConnectionView;
  detail?: string;
  toolCount?: number;
}

function statusLine(row: McpRowModel): string {
  return row.toolCount ? `${row.view.label} · ${row.toolCount} ${row.toolCount === 1 ? "tool" : "tools"}` : row.view.label;
}

/** The redesigned Customize page (dev channel): the same Personal data as
 * the legacy page, with each MCP server opening a read-only side drawer. */
export function CustomizeRedesign({ surfaceActive = true }: { surfaceActive?: boolean }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const width = useElementWidth(hostRef, { enabled: surfaceActive });
  const mode = sideDrawerMode(width);

  const [selection, setSelection] = useState(() => decodeCustomizeSelection(getSetting(SELECTION_SETTING_KEY, null)));
  const category = selection.category;
  const select = (next: CustomizeCategory) => {
    const decoded = decodeCustomizeSelection({ category: next });
    setSelection(decoded);
    setSetting(SELECTION_SETTING_KEY, decoded);
    setOpened(null);
  };

  const { layer, loading, error } = useSettingsLayer("user", undefined, surfaceActive);
  const servers = useMemo(() => readRawServers(layer?.doc), [layer?.doc]);
  const { bridge, execution, gatewayRead } = useMcpGatewayStatusRead(undefined, surfaceActive);
  const composedRead = useMcpComposedRead(bridge, execution, servers, surfaceActive);
  const composed = composedRead.data;

  const rows = useMemo(() => {
    const gateway = new Map<string, GatewayBackendStatusWire>((gatewayRead.data?.servers ?? []).map((row) => [row.name, row]));
    const gatewayError = gatewayRead.data?.error ?? null;
    const model = (server: RawServer, id: string, source: string): McpRowModel => {
      const managed = server.auth === "oauth" || server.auth === "header";
      const status = managed && gateway.get(asString(server.name))?.url === server.url ? gateway.get(asString(server.name)) : undefined;
      const down = managed && !!gatewayError;
      return {
        id, server, source,
        view: mcpConnectionView(server, undefined, down ? "error" : status?.state),
        detail: (down ? gatewayError : status?.detail) ?? undefined,
        toolCount: status?.state === "connected" ? status.tools?.length ?? status.toolCount : undefined,
      };
    };
    const ids = mcpRowIds(servers, "user");
    const own = servers.map((server, index) => model(server, ids[index]!, "Added by you"));
    const names = new Set(servers.map((server) => asString(server.name)));
    const inherited = (composed ?? [])
      .filter((row) => row.source !== "user" && !names.has(row.name))
      .map((row) => model(rawFromComposed(row), `${row.source}:${row.name}`, layerLabel(row.source)));
    return { own, inherited };
  }, [servers, composed, gatewayRead.data]);

  // The open drawer belongs to the engine connection it was opened under: a
  // server of the same name under another owner never opens in its place.
  const owner = bridge ? execution : null;
  const [opened, setOpened] = useState<{ owner: string; id: string } | null>(null);
  const openId = opened && opened.owner === owner ? opened.id : null;
  const lastOpenId = useRef<string | null>(null);
  const rowButtons = useRef(new Map<string, HTMLButtonElement>());
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const openRow = openId ? [...rows.own, ...rows.inherited].find((row) => row.id === openId) : undefined;
  const open = (id: string) => {
    if (owner === null) return;
    lastOpenId.current = id;
    setOpened({ owner, id });
  };
  // Another owner closes the drawer; a dropped connection (no owner) only
  // hides it until the same owner returns.
  useEffect(() => {
    if (opened && owner !== null && opened.owner !== owner) setOpened(null);
  }, [opened, owner]);
  // A server that vanished once its lists settled closes the drawer, and
  // focus that it held lands on the page heading.
  const settled = !loading && !!layer && !composedRead.loading;
  const vanished = !!openId && !openRow && settled;
  useEffect(() => {
    if (!vanished) return;
    setOpened(null);
    if (surfaceActive && (!document.activeElement || document.activeElement === document.body))
      headingRef.current?.focus({ preventScroll: true });
  }, [vanished, surfaceActive]);
  const covered = !!openRow && mode === "full";

  const scrollMemoryRef = useScrollMemoryRef(`customize:redesign:${category}`);
  const listRefs = useCallback((node: HTMLDivElement | null) => {
    listRef.current = node;
    scrollMemoryRef(node);
  }, [scrollMemoryRef]);

  const renderRow = (row: McpRowModel) => {
    const name = asString(row.server.name) || "(unnamed)";
    return (
      <div key={row.id} className="flex items-center">
        <ListRow
          ref={(node) => { if (node) rowButtons.current.set(row.id, node); else rowButtons.current.delete(row.id); }}
          variant="settings"
          selected={row.id === openId}
          aria-haspopup="dialog"
          aria-expanded={row.id === openId}
          onClick={() => open(row.id)}
        >
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-fg1 truncate text-xs leading-4.5 font-medium">{name}</span>
            <span className={cn("truncate text-3xxs leading-4", TONE_TEXT[row.view.tone])}>{statusLine(row)}</span>
          </span>
        </ListRow>
      </div>
    );
  };

  return (
    <div
      ref={hostRef}
      data-customize-redesign=""
      className="bg-bg1 relative flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden"
      {...(!surfaceActive ? { inert: "" } : {})}
    >
      <div ref={listRefs} className="min-h-0 flex-1 overflow-y-auto px-6" {...(covered ? { inert: "" } : {})}>
        <div className="mx-auto flex w-full max-w-160 flex-col gap-8 pt-12 pb-12">
          <h1 ref={headingRef} tabIndex={-1} className="text-fg1 m-0 text-lg leading-6 font-medium outline-none">Customize</h1>
          <Tabs value={category} onValueChange={(value) => select(value as CustomizeCategory)}>
            <TabsList aria-label="Customize">
              {CUSTOMIZE_CATEGORIES.map((id) => (
                <TabsTrigger
                  key={id}
                  value={id}
                  onPointerEnter={() => { if (surfaceActive && id === "skills") prefetchExtensions(USER_SKILLS_QUERY); }}
                  onFocus={() => { if (surfaceActive && id === "skills") prefetchExtensions(USER_SKILLS_QUERY); }}
                >
                  {CATEGORY_LABELS[id]}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          {category === "mcp" ? (
            <section aria-label="MCP servers" className="flex flex-col gap-6">
              <SettingsList aria-busy={(loading && servers.length === 0) || undefined}>
                {error ? <MessageRow tone="error" role="alert" flush>{error}</MessageRow> : null}
                {loading && servers.length === 0 ? (
                  ["46%", "34%"].map((skeletonWidth) => (
                    <div key={skeletonWidth} aria-hidden className="flex h-8 items-center">
                      <SkeletonLine style={{ width: skeletonWidth }} />
                    </div>
                  ))
                ) : rows.own.length === 0 ? (
                  <p className="text-fg2 m-0 text-xs leading-4.5">No servers yet.</p>
                ) : rows.own.map(renderRow)}
              </SettingsList>
              {rows.inherited.length > 0 ? (
                <SettingsGroup title="Inherited">{rows.inherited.map(renderRow)}</SettingsGroup>
              ) : composedRead.error && !composed && !error ? (
                <MessageRow tone="error" role="alert" flush>Couldn’t load inherited servers.</MessageRow>
              ) : null}
            </section>
          ) : (
            <CustomizeExtensionsSection query={USER_SKILLS_QUERY} surfaceActive={surfaceActive} />
          )}
        </div>
      </div>
      <SideDrawer
        open={!!openRow}
        mode={mode}
        onClose={() => setOpened(null)}
        returnFocusTo={() => (lastOpenId.current ? rowButtons.current.get(lastOpenId.current) ?? null : null)}
        escapeScope={listRef}
        active={surfaceActive}
      >
        {openRow ? <McpServerDrawerContent row={openRow} /> : null}
      </SideDrawer>
    </div>
  );
}

function McpServerDrawerContent({ row }: { row: McpRowModel }) {
  const name = asString(row.server.name) || "(unnamed)";
  const metadataId = useId();
  return (
    <>
      <SideDrawerHeader title={name} />
      <SideDrawerBody>
        <section aria-label="Status" className="flex flex-col gap-1">
          <p className={cn("m-0 text-xs leading-4.5 font-medium", DRAWER_STATUS_TEXT[row.view.tone])}>
            {statusLine(row)}
          </p>
          <p className="text-fg3 m-0 text-3xxs leading-4">{row.detail ?? row.view.hint}</p>
        </section>
        <section aria-labelledby={metadataId} className="flex flex-col gap-2">
          <h3 id={metadataId} className="text-fg1 m-0 text-xs leading-4.5 font-medium">Metadata</h3>
          <dl className="m-0 flex flex-col gap-2">
            {mcpServerMetadata(row.server, row.source).map((fact) => (
              <div key={fact.label} className="flex min-w-0 gap-4">
                <dt className="text-fg3 w-24 shrink-0 text-3xxs leading-4">{fact.label}</dt>
                <dd className={cn("text-fg2 m-0 min-w-0 text-3xxs leading-4 break-all", fact.mono && "font-mono")}>{fact.value}</dd>
              </div>
            ))}
          </dl>
        </section>
      </SideDrawerBody>
    </>
  );
}
