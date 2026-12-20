import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { RefreshCw } from "lucide-react";
import { CustomizeIcon } from "../../shared/ui/customize-icon";
import { ComposerToolGroups, countedMcpServers } from "./composer-tool-groups";
import { NativeBrowserAvailability } from "./native-browser-availability";
import {
  sessionToolGroups,
  sessionToolQuerySchema,
  type SessionToolQuery,
} from "@zeros/protocol/agent-extensions";
import { Button } from "../../shared/ui/primitives/button";
import { parseCloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { cloudMcpCache, cloudMcpKey, readCloudMcp } from "../agent-extensions/mcp-cloud-api";
import { getTeamStoreState } from "../team/team-store";
import { cloudOrganizationFor } from "../team/cloud-owner";
import { desktopOrganizationChoices } from "../team/personal-organization";
import { mcpCustomizeOrder, mcpOwnerNames, mcpRowLogos, mcpRowUrls } from "./composer-tool-owners";
import { mcpCustomLogos, mcpOrganizationLogoPlace } from "../agent-extensions/customize/mcp-custom-logos";
import { normalizeExternalHttpUrl } from "@zeros/protocol/external-url";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tooltip,
} from "../../shared/ui/primitives";
import { useBridge, useBridgeStatus } from "../../platform/bridge/use-bridge";
import { workspaceOp } from "../../platform/bridge/workspace-bridge";
import { shellOpenUrl } from "../../platform/app";
import {
  providerAuthRevision,
  subscribeProviderAuth,
} from "../../platform/provider-auth-state";
import { useRecoveringRead } from "../../state/use-recovering-read";
import {
  createSessionToolsResource,
  sessionToolsResource,
} from "./session-tools-cache";
import { RunStream } from "@/renderer/shared/ui/loading/run-stream";

const offline = {
  ...createSessionToolsResource(() =>
    Promise.reject(new Error("Connect to the workspace to view tools.")),
  ),
  identity: () => "offline",
  subscribe: () => () => {},
};

interface ComposerToolsProps {
  ownerId?: string;
  agentId: string | null;
  sessionId: string | null;
  workspaceId: string | null;
  concealed: boolean;
  onPrepare?: () => void;
  preparing?: boolean;
  preparationError?: string;
  cloudWorkspace?: boolean;
  /** "Manage in Customize" (Cust-MCP-Chat #3): the MCP servers this chat gets. */
  onManageMcp?: () => void;
}

/** A locally stateful composer island; opening never re-renders the transcript. */
export const ComposerTools = memo(function ComposerTools(
  props: ComposerToolsProps,
) {
  // Remount ephemeral focus/auth state when the semantic chat owner changes.
  return (
    <ToolsPopover
      key={JSON.stringify([
        props.ownerId ?? props.sessionId,
        props.agentId,
        props.workspaceId,
      ])}
      {...props}
    />
  );
});

function ToolsPopover({
  agentId,
  sessionId,
  workspaceId,
  concealed,
  onPrepare,
  preparing = false,
  preparationError,
  cloudWorkspace = false,
  onManageMcp,
}: ComposerToolsProps) {
  const bridge = useBridge();
  const resource = bridge ? sessionToolsResource(bridge) : offline;
  useSyncExternalStore(
    resource.subscribe,
    resource.identity,
    resource.identity,
  );
  useSyncExternalStore(
    subscribeProviderAuth,
    providerAuthRevision,
    providerAuthRevision,
  );
  const parsed = useMemo(
    () => sessionToolQuerySchema.safeParse({ agentId, sessionId, workspaceId }),
    [agentId, sessionId, workspaceId],
  );
  const query: SessionToolQuery | null = parsed.success ? parsed.data : null;
  const key = query ? resource.key(query) : null;
  const [open, setOpen] = useState(false);
  const [authState, setAuthState] = useState<{
    key: string;
    toolId?: string;
    error?: string;
  } | null>(null);
  const authBusy = authState?.key === key && !authState.error ? (authState.toolId ?? null) : null;
  const authError = authState?.key === key ? (authState.error ?? null) : null;
  const authFlight = useRef<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const escaped = useRef(false);
  const current = useRef<string | null>(null);
  current.current = concealed ? null : key;
  const visible = open && !concealed;
  const connected = useBridgeStatus(workspaceId) === "connected";
  const enabled = !concealed && !!bridge && connected;
  const read = useRecoveringRead(resource.cache, key, resource.fetch, {
    enabled: enabled && visible && !preparing,
    maxAgeMs: 5_000,
    connected,
    folder: workspaceId ?? "",
  });
  const titleId = useId();
  // A cloud chat can get your server and your organization's of one name;
  // name them by owner from the organization's list Customize reads.
  const cloudOrganizationId = cloudWorkspace ? parseCloudWorkspaceKey(workspaceId)?.organizationId ?? null : null;
  const cloudListKey = cloudOrganizationId ? cloudMcpKey(cloudOrganizationId) : null;
  const cloudList = useRecoveringRead(cloudMcpCache, cloudListKey, readCloudMcp, {
    enabled: visible && cloudListKey !== null,
    maxAgeMs: 5 * 60_000,
  });
  const displayNames = useMemo(() => {
    if (!cloudOrganizationId || !cloudList.data || !read.data) return undefined;
    const organizationName = desktopOrganizationChoices(getTeamStoreState().me ?? null)
      .find((candidate) => cloudOrganizationFor(candidate)?.id === cloudOrganizationId)?.name ?? null;
    const entries = sessionToolGroups(read.data).find((group) => group.kind === "mcp")?.entries ?? [];
    return mcpOwnerNames(entries, cloudList.data, organizationName);
  }, [read.data, cloudList.data, cloudOrganizationId]);
  const serverUrls = useMemo(() => {
    if (!cloudList.data || !read.data) return undefined;
    const entries = sessionToolGroups(read.data).find((group) => group.kind === "mcp")?.entries ?? [];
    return mcpRowUrls(entries, cloudList.data);
  }, [read.data, cloudList.data]);
  // Chosen logos (Cust-MCP-Add-flows #2): a cloud chat's rows by their own
  // server, other names by the organization's list, which is remembered for
  // the Ask card too.
  const serverLogos = useMemo(() => {
    if (!cloudList.data || !read.data) return undefined;
    const entries = sessionToolGroups(read.data).find((group) => group.kind === "mcp")?.entries ?? [];
    return mcpRowLogos(entries, cloudList.data);
  }, [read.data, cloudList.data]);
  const logoPlaces = useMemo(() => cloudOrganizationId ? [mcpOrganizationLogoPlace(cloudOrganizationId)] : undefined, [cloudOrganizationId]);
  useEffect(() => {
    if (!cloudOrganizationId || !cloudList.data) return;
    mcpCustomLogos.remember(mcpOrganizationLogoPlace(cloudOrganizationId),
      cloudList.data.map((extension) => ({ name: typeof extension.config.name === "string" ? extension.config.name : "", logo: extension.logo })));
  }, [cloudOrganizationId, cloudList.data]);
  // A cloud chat lists its servers in Customize's order (Cust-MCP-Chat #3).
  const customizeOrder = useMemo(() => {
    if (!cloudList.data || !read.data) return undefined;
    const entries = sessionToolGroups(read.data).find((group) => group.kind === "mcp")?.entries ?? [];
    return mcpCustomizeOrder(entries, cloudList.data);
  }, [read.data, cloudList.data]);
  // The open list refreshes itself; Refresh is offered only where there is
  // something to retry: a failed start or read, or nothing reported yet.
  const retryable = !!preparationError || !!read.error
    || (!!read.data && sessionToolGroups(read.data).every((group) => group.entries.length === 0));
  // The trigger's name counts the servers this chat gets once a read has listed them.
  const serverCount = useMemo(() => {
    if (!read.data) return null;
    const entries = sessionToolGroups(read.data).find((group) => group.kind === "mcp")?.entries ?? [];
    return countedMcpServers(entries);
  }, [read.data]);
  const refreshTools = read.refresh;
  useEffect(() => {
    if (concealed) setOpen(false);
  }, [concealed]);
  useEffect(() => {
    current.current = concealed ? null : key;
    return () => {
      current.current = null;
    };
  }, [concealed, key]);
  // Only the open, visible popover polls. The cache shares reads with intent
  // warming and retains the last confirmed same-session rows during refresh.
  useEffect(() => {
    if (
      !visible ||
      !enabled ||
      preparing ||
      !key ||
      read.data?.state === "unsupported"
    )
      return;
    const refresh = () => {
      if (document.visibilityState !== "hidden") refreshTools();
    };
    const timer = window.setInterval(refresh, 5_000);
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [visible, enabled, preparing, key, refreshTools, read.data?.state]);
  const warm = () => {
    if (enabled && !preparing && key)
      void resource.cache
        .load(key, () => resource.fetch(key), { maxAgeMs: 5_000 })
        .catch(() => {});
  };
  const authenticate = useCallback(
    async (toolId: string) => {
      if (!bridge || !query || !key || !enabled || authFlight.current === key)
        return;
      authFlight.current = key;
      setAuthState({ key, toolId });
      try {
        const result = (await workspaceOp(
          bridge,
          "tools.session.authenticate",
          { ...query, toolId },
          20_000,
        )) as { authorizationUrl?: unknown };
        if (current.current !== key || !resource.isCurrent(key)) return;
        const url = normalizeExternalHttpUrl(result.authorizationUrl);
        if (!url) throw new Error("Invalid authentication link");
        await shellOpenUrl(url);
        if (current.current === key) refreshTools();
      } catch {
        if (current.current === key)
          setAuthState({
            key,
            toolId,
            error: "Could not open authentication. Try Sign in again.",
          });
      } finally {
        if (authFlight.current === key) authFlight.current = null;
        if (current.current === key)
          setAuthState((state) => (state?.error ? state : null));
      }
    },
    [bridge, query, key, enabled, resource, refreshTools],
  );
  return (
    <Popover
      open={visible}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (nextOpen && enabled) onPrepare?.();
      }}
    >
      <Tooltip label="Tools" disabled={visible}>
        <PopoverTrigger asChild>
          <IconButton
            type="button"
            size="standard"
            label={serverCount ? `Tools, ${serverCount} ${serverCount === 1 ? "MCP server" : "MCP servers"}` : "Tools"}
            data-composer-tools-trigger=""
            ref={trigger}
            onPointerEnter={warm}
            onFocus={warm}
          >
            <CustomizeIcon />
          </IconButton>
        </PopoverTrigger>
      </Tooltip>
      <PopoverContent
        side="top"
        align="end"
        // 360px as Cust-MCP-Chat #3 draws it; the one scroll owner: the old
        // 320px list cap plus the header.
        className="w-90 p-3 max-h-[min(24rem,var(--radix-popover-content-available-height))]"
        aria-labelledby={titleId}
        data-composer-tools=""
        onEscapeKeyDown={() => {
          escaped.current = true;
        }}
        onCloseAutoFocus={(event) => {
          if (
            concealed ||
            !trigger.current?.isConnected ||
            trigger.current.closest("[hidden], [inert]")
          ) {
            event.preventDefault();
          } else if (escaped.current) {
            // A rapid pointer-close/reopen can retain Radix's outside-interaction
            // flag until its exit animation ends. Escape still returns focus.
            event.preventDefault();
            trigger.current.focus();
          }
          escaped.current = false;
        }}
      >
        <div className="mb-1 flex items-center justify-between gap-2 pl-1.5">
          <h2 id={titleId} className="text-fg3 text-xs leading-4.5">
            MCP servers in this chat
          </h2>
          {retryable ? (
          <IconButton
            type="button"
            size="standard"
            label="Refresh tools"
            className="text-fg2 hover:text-fg2"
            disabled={
              !enabled ||
              preparing ||
              (!key && !onPrepare) ||
              read.loading ||
              read.refreshing
            }
            onClick={() => {
              onPrepare?.();
              if (key) read.refresh();
            }}
          >
            <RefreshCw className="size-3.5" />
          </IconButton>
          ) : null}
        </div>
        {cloudWorkspace && (
          <div className="mb-3">
            <NativeBrowserAvailability provider={agentId} />
          </div>
        )}
        {!enabled ? (
          <p className="text-fg2 text-xs">
            Connect to the workspace to view tools.
          </p>
        ) : preparationError ? (
          <p role="alert" className="text-red-text text-xs">
            {preparationError}
          </p>
        ) : preparing ? (
          <p role="status" className="text-fg2 text-xs">
            Starting agent and loading tools…
          </p>
        ) : !key ? (
          <p className="text-fg2 text-xs">
            {onPrepare
              ? "Preparing this chat’s tools…"
              : "Select an agent to load tools."}
          </p>
        ) : !read.data && !read.error ? (
          <p
            role="status"
            className="text-fg2 flex items-center gap-2 py-2 text-xs"
          >
            <RunStream size={14} className="text-(--loader-active)" />
            Loading tools…
          </p>
        ) : null}
        {enabled && read.data && (
          <ComposerToolGroups
            snapshot={read.data}
            authBusy={authBusy}
            authFailed={authState?.key === key && authState.error ? (authState.toolId ?? null) : null}
            onAuthenticate={authenticate}
            displayNames={displayNames}
            customizeOrder={customizeOrder}
            serverUrls={serverUrls}
            serverLogos={serverLogos}
            logoPlaces={logoPlaces}
          />
        )}
        {(read.error || authError) && (
          <p role="alert" className="text-red-text mt-2 text-xs">
            {authError ??
              (read.data
                ? "Could not refresh. Showing the last confirmed tool status."
                : "Could not load tools. Refresh to retry.")}
          </p>
        )}
        {onManageMcp && (
          <div className="border-border1 mt-1 border-t pt-1">
          <Button
            type="button"
            variant="ghost"
            className="w-full justify-start"
            data-composer-tools-manage=""
            onClick={() => {
              setOpen(false);
              onManageMcp();
            }}
          >
            <CustomizeIcon />
            Manage in Customize
          </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
