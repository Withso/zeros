// The server drawer (Cust-MCP-Drawer, Cust-MCP-Roles): a header with the
// status and a ··· menu (Edit, Remove), then cards: Use and "This computer
// only", the account, Used in for servers in every repository, a command
// server's Command card, Tools (Off / Ask / Allow by group and by tool where
// the runtime enforces it, Ask only where something asks; otherwise a list),
// and Metadata last.
// Changes save as you go; Edit is its own step with Cancel and Save. A server
// an admin removed keeps only its notice and Metadata (Cust-MCP-Roles #3).

import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { Ban, ChevronDown, CircleAlert, CircleCheck, Copy, Ellipsis, ExternalLink, Lock, RefreshCw, Search, TriangleAlert, X } from "lucide-react";

import { cn } from "../../../shared/ui/cn";
import { Input } from "../../../shared/ui";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../../../shared/ui/primitives/input-group";
import { Button } from "../../../shared/ui/primitives/button";
import { Switch } from "../../../shared/ui/primitives/switch";
import { Checkbox } from "../../../shared/ui/primitives/checkbox";
import { Separator } from "../../../shared/ui/primitives/separator";
import { SegmentedControl } from "../../../shared/ui/primitives/segmented-control";
import { MessageRow } from "../../../shared/ui/primitives/message-row";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../../shared/ui/primitives/select";
import { SkeletonLine } from "../../../shared/ui/primitives/skeleton";
import { SideDrawerBody, SideDrawerFooter, SideDrawerHeader } from "../../../shared/ui/primitives/side-drawer";
import { Badge } from "../../../shared/ui/primitives/badge";
import { IconButton } from "../../../shared/ui/primitives/icon-button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../../../shared/ui/primitives/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "../../../shared/ui/primitives/popover";
import { SETTINGS_CARD_LIST_CLS, SettingsList, SettingsRow } from "../../settings/settings-ui";
import { mcpDraftError, type McpSecretChanges } from "../mcp-form-save";
import { asString, endpointSummary, isEnabled, secureDraftFromServer, transportOf, type Draft, type RawServer } from "../mcp-server-model";
import type { McpServerOutput } from "@zeros/protocol/agent-extensions";
import type { McpCloudLogs } from "./mcp-cloud-logs";
import { connectionDraftFrom, McpConnectionForm, usableConnectionDraft, type ConnectionDraft } from "./mcp-connection-form";
import {
  cloudSecretChanges,
  cloudSecretFieldId,
  attentionText,
  cloudSecretFields,
  connectionSteps,
  commandFacts,
  mcpConfigurationText,
  mcpServerMetadata,
  moveConfirmText,
  moveNameClash,
  moveNameError,
  repositoryAccountChoice,
  serverNames,
  serverUrlHint,
  suggestedMoveName,
  statusPill,
  switchesToSignIn,
  askEnforced,
  cappedToolOptions,
  editableToolRules,
  memberModeOf,
  memberToolRulesOf,
  stricterMode,
  withMemberGroupMode,
  withMemberToolMode,
  type McpToolRules,
  toolAccessEnforced,
  toolModeOf,
  type McpToolGroup,
  type McpToolMode,
  toolLabel,
  toolText,
  toolsUpdatedText,
  usedInChoices,
  usedInChoicesSummary,
  usedInSummary,
  type ThisComputerOnly,
  type UsedInChoice,
} from "./mcp-drawer-model";
import { McpLogo } from "./mcp-logo";
import { McpAccountsList, type McpAccountsActions } from "./mcp-accounts-section";
import type { LocalMcpAccounts } from "./mcp-local-accounts";
import { mcpDisplayName } from "./mcp-logo-catalog";
import { copyToClipboardWithFallback } from "../../../shared/lib/clipboard";
import { toast } from "../../../shared/ui/primitives/elements";
import type { McpRow } from "./mcp-view-sources";
import type { McpProbeResult } from "../mcp-server-editor";

/** The dot in the header's status pill: the same dot the list rows use. */
const STATUS_DOT: Record<McpRow["tone"], string | null> = {
  neutral: null,
  success: "bg-green-text",
  warning: "bg-yellow-text",
  error: "bg-red-text",
};
const STATUS_TEXT: Record<McpRow["tone"], string | undefined> = {
  neutral: undefined,
  success: undefined,
  warning: "text-yellow-text",
  error: "text-red-text",
};
/** A connection step's mark (Cust-MCP-Signin #4, Cust-MCP-Add-flows #3):
 * circled checks, a turning arrow for the step under way, a red mark where
 * it stopped and a struck circle for the steps not reached. */
const STEP_ICON: Record<"done" | "failed" | "active" | "pending", ReactNode> = {
  done: <CircleCheck aria-hidden="true" className="text-green-text size-3.5 shrink-0" />,
  failed: <CircleAlert aria-hidden="true" className="text-red-text size-3.5 shrink-0" />,
  active: <RefreshCw aria-hidden="true" className="text-accent-text size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />,
  pending: <Ban aria-hidden="true" className="text-fg3 size-3.5 shrink-0" />,
};
const STEPS_CARD_CLS = "bg-bg1-raised border-border1 flex flex-col gap-2 rounded-lg border px-4 py-3";
/** The command and its output, or a failed check's request, as a code block. */
const LOG_CLS = "bg-bg2 text-fg2 m-0 max-h-40 overflow-auto rounded-md px-3 py-2 font-mono text-3xxs leading-4 break-all whitespace-pre-wrap";

/** One warning in place of the drawer's cards (Cust-MCP-Signin-2): its
 * sentence beside the warning mark, and its buttons under it. */
function WarningCallout({ label, children, actions, ...data }: { label: string; children: ReactNode; actions?: ReactNode } & Record<`data-${string}`, string>) {
  return (
    <div role="group" aria-label={label} className={STEPS_CARD_CLS} {...data}>
      <div className="flex items-start gap-2">
        <TriangleAlert aria-hidden="true" className="text-yellow-text mt-0.5 size-3.5 shrink-0" />
        <p className="text-fg1 m-0 text-xs leading-4.5">{children}</p>
      </div>
      {actions ? <div className="flex items-center justify-end gap-2">{actions}</div> : null}
    </div>
  );
}
const TOOL_SEARCH_FROM = 12;
/** The drawer opens on this many tools, then "Show N more" (Cust-MCP-States #1). */
export const TOOL_FIRST = 6;
/** Long catalogs show this many more at a time. */
export const TOOL_PAGE = 50;
const SIGN_IN_OPTIONS = [
  { value: "oauth", label: "Sign in" },
  { value: "header", label: "API key" },
  { value: "none", label: "None" },
] as const;
const OFF_ALLOW = [
  { value: "off", label: "Off" },
  { value: "allow", label: "Allow" },
] as const;
const OFF_ASK_ALLOW = [
  { value: "off", label: "Off" },
  { value: "ask", label: "Ask" },
  { value: "allow", label: "Allow" },
] as const;
/** Read-only: tools the server marks as only reading; Can make changes: every other tool. */
const TOOL_GROUPS: readonly { group: McpToolGroup; label: string }[] = [
  { group: "read_only", label: "Read-only" },
  { group: "changes", label: "Can make changes" },
];
const MODE_LABEL: Record<McpToolMode, string> = { off: "Off", ask: "Ask", allow: "Allow" };

/** A member's tool limit, set by admins (Cust-MCP-Roles #2): the mode with a
 * lock, as a required Use reads, not controls that never move. */
function LockedMode({ mode }: { mode: McpToolMode }) {
  return (
    <span className="text-fg2 inline-flex items-center gap-1 text-xs leading-4.5" data-mcp-tool-locked="">
      <Lock aria-hidden="true" className="size-3.5" />{MODE_LABEL[mode]}
    </span>
  );
}

export function statusLine(row: Pick<McpRow, "status" | "tone" | "toolCount" | "server" | "memberOff" | "notUsedHere" | "notRunning"> & Partial<Pick<McpRow, "storage" | "owner" | "movedToCloud" | "thisComputer">>): string {
  if (row.notRunning) return "not running";
  if (row.notUsedHere) return "Off in this repository";
  if (row.memberOff && isEnabled(row.server)) return "Off for you";
  if (row.tone === "warning" || row.tone === "error") return attentionText(row);
  const label = isEnabled(row.server) && transportOf(row.server) === "stdio" ? "Starts with each chat" : row.status.label;
  return row.toolCount ? `${label} · ${toolText(row.toolCount)}` : label;
}

/** A comparable form of what a save sends, without row ids. */
function draftSignature(value: ConnectionDraft): string {
  const draft = usableConnectionDraft(value);
  const rows = (list: Draft["env"]) => list.filter((row) => row.key.trim() || row.value).map(({ id: _id, ...row }) => row);
  return JSON.stringify({ ...draft, argsText: undefined, env: rows(draft.env), headers: rows(draft.headers) });
}

/** A titled group: the title with an optional note on the right and an
 * optional hint under it, then its card. */
function Section({ title, meta, action, hint, children, className }: { title: string; meta?: string; action?: ReactNode; hint?: string; children: ReactNode; className?: string }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className={cn("flex flex-col gap-2", className)}>
      <div className="flex flex-col gap-0.5 px-0.5">
        <div className="flex min-h-6 items-center gap-1.5">
          <h3 id={id} className="text-fg1 m-0 flex min-w-0 flex-1 items-center gap-1.5 text-xs leading-4.5 font-medium">
            {title}
            {meta ? <span className="text-fg3 ml-auto text-3xxs leading-4 font-normal">{meta}</span> : null}
          </h3>
          {action}
        </div>
        {hint ? <p className="text-fg3 m-0 text-3xxs leading-4">{hint}</p> : null}
      </div>
      {children}
    </section>
  );
}

/** A Zeros server's output kept by a cloud workspace (U11, Cust-MCP-Accounts
 * #3), shown here as there is no Finder in the cloud. Each person sees only
 * the output of their own runs; another workspace is a pick away. */
function CloudLogsSection({ logs, onClose }: { logs: McpCloudLogs; onClose: () => void }) {
  const [chosen, setChosen] = useState<string | null>(null);
  const place = logs.places.find((entry) => entry.key === chosen) ?? logs.places[0]!;
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ key: string; output?: McpServerOutput; failed?: boolean } | null>(null);
  const read = logs.read;
  useEffect(() => {
    let current = true;
    void read(place.key).then(
      (output) => { if (current) setResult({ key: place.key, output }); },
      () => { if (current) setResult({ key: place.key, failed: true }); },
    );
    return () => { current = false; };
  }, [read, place.key, attempt]);
  // Another workspace's answer never shows here; a refresh keeps the last one until it lands.
  const shown = result?.key === place.key ? result : null;
  return (
    <Section title="Logs">
      <div className="flex min-w-0 items-center gap-2">
        {logs.places.length > 1 ? (
          <Select value={place.key} onValueChange={setChosen}>
            <SelectTrigger size="compact" aria-label="Workspace"><SelectValue /></SelectTrigger>
            <SelectContent>
              {logs.places.map((entry) => <SelectItem key={entry.key} value={entry.key}>{entry.label}</SelectItem>)}
            </SelectContent>
          </Select>
        ) : <span className="text-fg3 min-w-0 truncate text-3xxs leading-4">{place.label}</span>}
        <span className="ml-auto flex items-center gap-1">
          <IconButton size="compact" label="Refresh logs" onClick={() => setAttempt((count) => count + 1)}><RefreshCw /></IconButton>
          <IconButton size="compact" label="Close logs" onClick={onClose}><X /></IconButton>
        </span>
      </div>
      {!shown ? (
        <div aria-busy="true" className="flex h-10 flex-col justify-center gap-2"><SkeletonLine style={{ width: "62%" }} /></div>
      ) : shown.failed ? (
        <div className="flex items-center gap-2">
          <span role="alert" className="text-red-text text-xs leading-4.5">Couldn’t read the logs.</span>
          <Button variant="secondary" size="compact" className="ml-auto" onClick={() => setAttempt((count) => count + 1)}>Retry</Button>
        </div>
      ) : shown.output?.lines.length ? (
        <pre data-mcp-log="" className="bg-bg2 text-fg2 m-0 max-h-80 overflow-auto rounded-md px-3 py-2 font-mono text-3xxs leading-4 break-all whitespace-pre-wrap">
          {shown.output.lines.join("\n")}
        </pre>
      ) : <p className="text-fg3 m-0 text-xs leading-4.5">No output yet</p>}
    </Section>
  );
}

/** The tools card (Cust-MCP-States #1): SETTINGS_CARD_LIST_CLS split in two,
 * so its search row and its list share one card. */
const TOOLS_CARD_CLS = "bg-bg1-raised border-border1 divide-border1 flex flex-col divide-y rounded-lg border px-4";
const TOOLS_LIST_CLS = "divide-border1 m-0 flex list-none flex-col divide-y p-0 [&>*]:py-2.5";

export interface McpServerDrawerActions {
  onToggle: (enabled: boolean) => void;
  onToolChange: (tool: string, mode: McpToolMode) => void;
  /** The default for a group's tools without their own rule. */
  onToolGroupChange?: (group: McpToolGroup, mode: McpToolMode) => void;
  onSaveConnection: (draft: Draft) => Promise<boolean>;
  /** Saves the logo picked in Edit, or null to Reset it (Cust-MCP-Add-flows
   * #2), for the server as `name` now names it. Absent: it can't be changed. */
  onSetLogo?: (logo: string | null, name: string) => Promise<boolean>;
  onRemove: () => void;
  onSignIn: () => void;
  onSignInWithoutBrowser?: () => void;
  onCancelSignIn: () => void;
  onRetry?: () => void;
  /** Check the saved connection now and list its tools (This computer
   * servers that don't report through the gateway). */
  onCheck?: () => void;
  /** Read the server's tools again (Cust-MCP-States #1 Refresh). */
  onRefreshTools?: () => void;
  onSignOut?: () => void;
  /** Show this server's output log on this Mac (Cust-MCP-Accounts #3): only
   * where the engine keeps one, so never for a Zeros server. */
  onOpenLogs?: () => void;
  /** While signing in: open the sign-in page again, where its link is known. */
  onOpenBrowserAgain?: () => void;
  onAddToMine?: () => void;
  /** Move between This computer and Myself, after the inline confirm. A
   * Myself server's stored secrets come typed again (D76); `name` is the new
   * name when the other place already has one by its name (D29). */
  onMove?: (toThisComputer: boolean, secrets?: McpSecretChanges, name?: string) => Promise<boolean>;
  /** An organization server: the person's own Use switch (D5). */
  onUse?: (use: boolean) => void;
  /** An organization server: the member's own rules, which only make its
   * tools stricter for them (U9); null clears them. */
  onMemberToolRules?: (rules: McpToolRules | null) => void;
  /** An organization server's admins: whether members can turn it off (D81). */
  onRequired?: (required: boolean) => void;
  /** A server for every repository: include or exclude one (D45, D85). */
  onUsedIn?: (repository: string, used: boolean) => void;
  /** Used in's New repositories (Cust-MCP-Repos #1): off keeps it in `repositories`, the ones the list shows
   * as used, and out of any added later. */
  onUsedInNew?: (used: boolean, repositories: string[]) => void;
  /** A repository view: the account this repository signs in with. */
  onRepositoryAccount?: (accountId: string) => void;
  /** A Myself or organization server's own accounts, or a This computer
   * server's (Cust-MCP-Accounts): the list with its ··· menu and Add account,
   * in place of one sign-in row. */
  accounts?: McpAccountsActions;
}

/** The organization's repositories for Used in; `data` is undefined until read. */
export interface McpDrawerRepositories {
  data: readonly { value: string; label: string }[] | undefined;
  error: string | null;
}

/** D33 in place (Cust-MCP-Signin-2 #1): the server takes neither Zeros'
 * published identity nor registration, so it asks for its own OAuth app here,
 * with the callback URL to paste into it, each field beside its label. Sign
 * in saves the identity, then signs in once the saved server comes back.
 * Members get only the warning above, which tells them to ask an admin. */
function ClientIdentityFix({ row, callbackUrl, disabled, onSave }: {
  row: McpRow;
  callbackUrl: string | null;
  disabled: boolean;
  onSave: (draft: Draft) => Promise<boolean>;
}) {
  const id = useId();
  const initial = useMemo(() => secureDraftFromServer(row.server), [row.server]);
  const [clientId, setClientId] = useState(initial.oauthMode === "custom" ? initial.oauthClientId : "");
  const [secret, setSecret] = useState("");
  const [scopes, setScopes] = useState(initial.oauthScopes);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [missingClient, setMissingClient] = useState(false);
  const save = async () => {
    // Sign in is always offered (Cust-MCP-Signin-2 #1); it first asks for what is missing.
    if (!clientId.trim()) { setMissingClient(true); setError("Add the client ID from the OAuth app."); return; }
    setMissingClient(false);
    const draft: Draft = { ...initial, oauthMode: "custom", oauthClientId: clientId.trim(), oauthClientSecret: secret, clearOAuthClientSecret: false, oauthScopes: scopes };
    const problem = mcpDraftError(draft);
    if (problem) { setError(problem); return; }
    setError(null);
    setSaving(true);
    try { await onSave(draft); } finally { setSaving(false); }
  };
  const copyCallback = async () => {
    if (!callbackUrl) return;
    if (await copyToClipboardWithFallback(callbackUrl)) toast.success("Callback URL copied");
    else toast.error("Couldn’t copy the callback URL. Select it and copy it.");
  };
  const fieldCls = "text-fg1 w-48 font-sans text-xs";
  return (
    <Section title="Advanced client identity">
      <fieldset disabled={disabled || saving} className={cn("m-0 flex min-w-0 flex-col divide-y", SETTINGS_CARD_LIST_CLS)}>
        <SettingsRow label="Client ID" htmlFor={`${id}-client`}>
          <Input id={`${id}-client`} aria-label="Client ID" value={clientId} aria-invalid={missingClient || undefined}
            onChange={(event) => { setClientId(event.target.value); if (missingClient && event.target.value.trim()) { setMissingClient(false); setError(null); } }}
            className={fieldCls} spellCheck={false} autoComplete="off" />
        </SettingsRow>
        <SettingsRow label="Client secret" htmlFor={`${id}-secret`} hint={row.storage === "cloud" ? "Saved on Zeros, encrypted" : "Saved on this computer, encrypted"}>
          <Input id={`${id}-secret`} aria-label="Client secret" type="password" autoComplete="new-password" value={secret}
            onChange={(event) => setSecret(event.target.value)} className={fieldCls} />
        </SettingsRow>
        {callbackUrl ? (
          <SettingsRow label="Callback URL" hint="Paste this into the OAuth app">
            <span className="text-fg2 max-w-48 truncate font-mono text-3xxs leading-4" title={callbackUrl} data-mcp-callback-url="">
              {callbackUrl.replace(/^https?:\/\//, "")}
            </span>
            <Button variant="secondary" size="compact" onClick={() => void copyCallback()}><Copy aria-hidden="true" />Copy</Button>
          </SettingsRow>
        ) : null}
        <SettingsRow label="Scopes" htmlFor={`${id}-scopes`} hint="Optional">
          <Input id={`${id}-scopes`} aria-label="Scopes" value={scopes} onChange={(event) => setScopes(event.target.value)}
            placeholder="read write" className={fieldCls} spellCheck={false} />
        </SettingsRow>
        {error ? <MessageRow tone="error" role="alert" flush>{error}</MessageRow> : null}
        <div className="flex justify-end">
          <Button variant="primary" size="compact" loading={saving} onClick={() => void save()}>Sign in</Button>
        </div>
      </fieldset>
    </Section>
  );
}

export function McpServerDrawerContent({ row, organizationName, locked, busy, signingIn, signInWaiting, signInWaitingFor = null, checking = false, tools, readOnlyTools, toolsUpdatedAt, removed = false, placement = null, moveDestination = null, repository = null, repositories, localUsedIn = null, localNewRepositories = null, localAccounts = null, waitingForCode = false, lastCheck, callbackUrl = null, cloudLogs = null, actions }: {
  row: McpRow;
  organizationName: string | null;
  /** Why this server can't be changed now, such as being offline. */
  locked?: string | null;
  /** A write for this page is in flight. */
  busy: boolean;
  signingIn: boolean;
  /** Another server's sign-in is in progress (one at a time). */
  signInWaiting: boolean;
  /** That server's name, where it is signing in (Cust-MCP-Signin #1). */
  signInWaitingFor?: string | null;
  /** A connection check for this server is running. */
  checking?: boolean;
  tools?: readonly string[];
  /** The names in `tools` the server marks read-only; the rest can make changes. */
  readOnlyTools?: readonly string[];
  /** When `tools` was read (ms since the epoch), if known (Cust-MCP-States #1). */
  toolsUpdatedAt?: number;
  /** An admin removed this organization server while it was open
   * (Cust-MCP-Roles #3): only what it was stays. */
  removed?: boolean;
  /** The "This computer only" choice, where it applies (D18). */
  placement?: ThisComputerOnly | null;
  /** Where a move would put it, and the servers already there, so a name
   * they use stops the move for a new one (D29). */
  moveDestination?: { place: string; servers: readonly RawServer[] } | null;
  /** The repository view the drawer opened from, if any. */
  repository?: string | null;
  repositories?: McpDrawerRepositories;
  /** A This computer sign-in server's accounts in the local store, once read. */
  localAccounts?: LocalMcpAccounts | null;
  /** A This computer server for every repository: Used in over the repositories on this Mac (D45, D85). Null
   * where it doesn't apply, or while This computer servers still come from settings files. */
  localUsedIn?: readonly UsedInChoice[] | null;
  /** Whether repositories added later on this Mac use that server; null from an engine that can't say. */
  localNewRepositories?: boolean | null;
  /** Signing this server in without a browser: the code is pasted in the
   * dialog over the page (Cust-MCP-Signin #2). */
  waitingForCode?: boolean;
  /** The last connection check of this exact definition, if any. */
  lastCheck?: McpProbeResult;
  /** Where this server's sign-in returns: the control plane's callback for
   * Zeros-saved servers, this computer's loopback one otherwise (D33). */
  callbackUrl?: string | null;
  /** A Zeros server's output in the organization's connected cloud workspaces (U11), or null. */
  cloudLogs?: McpCloudLogs | null;
  actions: McpServerDrawerActions;
}) {
  const name = mcpDisplayName(row.server) || "(unnamed)";
  const editable = row.canEdit && !locked;
  const oauth = transportOf(row.server) !== "stdio" && row.server.auth === "oauth";
  // A command server shows its Command card in place of a status card
  // (Cust-MCP-Repos #2, Cust-MCP-RunsIn #3).
  const command = commandFacts(row.server, row.storage);
  const enabled = isEnabled(row.server);
  const signature = JSON.stringify(row.server);
  const initial = useMemo(() => connectionDraftFrom(secureDraftFromServer(row.server)), [signature]); // eslint-disable-line react-hooks/exhaustive-deps
  const [connection, setConnection] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  // A saved or refreshed definition replaces the form; an unchanged refresh
  // (the same definition read again) keeps what the person is typing.
  useEffect(() => { setConnection(initial); setFormError(null); }, [initial]);
  const dirty = draftSignature(connection) !== draftSignature(initial);
  const savedLogo = row.customLogo ?? null;
  const logoChanged = connection.logo !== undefined && connection.logo !== savedLogo;
  const [toolQuery, setToolQuery] = useState("");
  const toolControls = toolAccessEnforced(row);
  // Q9: Ask shows wherever something asks before the tool runs.
  const toolOptions = askEnforced(row) ? OFF_ASK_ALLOW : OFF_ALLOW;
  const toolRules = editableToolRules(row);
  const readOnlySet = new Set(readOnlyTools ?? []);
  const toolList = tools ?? [];
  const [toolLimit, setToolLimit] = useState(TOOL_FIRST);
  const toolNeedle = toolQuery.trim().toLowerCase();
  const matchingTools = toolNeedle ? toolList.filter((tool) => tool.toLowerCase().includes(toolNeedle) || toolLabel(tool).toLowerCase().includes(toolNeedle)) : toolList;
  const shownTools = matchingTools.slice(0, toolLimit);
  // Tools from a check stay hidden while the server needs sign-in.
  const toolsShown = toolList.length > 0 && row.status.action !== "connect";
  // An organization server: each member's own Use (D5). Used in (D45) for
  // shared servers and your own (D85), which only those who can edit it
  // change. Control planes before these choices send neither.
  const shared = row.storage === "cloud" && row.owner === "organization";
  const memberUse = shared && row.cloud?.use !== undefined && !!actions.onUse;
  // D81: admins require it, so no one turns it off for themselves. Control
  // planes before this choice send no `required`.
  const required = shared && row.cloud?.required === true;
  const fixedOn = required && !row.canEdit && enabled;
  const member = shared && !row.canEdit;
  // U9: a member's own rules, only where the control plane keeps them. Each
  // tool runs at the stricter of the admins' mode and theirs.
  const ownRules = member ? memberToolRulesOf(row.cloud) : undefined;
  const ownRulesEditable = ownRules !== undefined && !!actions.onMemberToolRules;
  const ownRulesDisabled = !!locked || busy;
  // Admins choose Used in; members read it, so they know where it is not
  // used (D72 A).
  const cloudUsedIn = row.storage === "cloud" && !row.repository && row.cloud?.usedIn !== undefined ? row.cloud.usedIn.excluded : null;
  // This computer: the repositories on this Mac, read from the Local engine (D45, D85).
  const thisComputerUsedIn = row.storage === "local" ? localUsedIn : null;
  const usedInEditable = editable && !!actions.onUsedIn;
  // New repositories (Cust-MCP-Repos #1): null where the control plane or engine can't keep it.
  const newRepositories = thisComputerUsedIn ? localNewRepositories ?? null
    : cloudUsedIn ? row.cloud?.usedIn?.newRepositories ?? null : null;
  const cloudIncluded = row.cloud?.usedIn?.included;
  const included = useMemo(() => newRepositories === false && cloudUsedIn ? cloudIncluded ?? [] : null, [newRepositories, cloudUsedIn, cloudIncluded]);
  // A member reads Used in only where it leaves repositories out (D72 A); in
  // every repository there is nothing to read (Cust-MCP-Roles #2).
  const everywhereForMember = member && cloudUsedIn !== null && cloudUsedIn.length === 0 && included === null;
  const usedIn = (cloudUsedIn !== null && !everywhereForMember) || thisComputerUsedIn !== null;
  const [repoQuery, setRepoQuery] = useState("");
  const [repoLimit, setRepoLimit] = useState(TOOL_PAGE);
  const repoChoices = useMemo(() => thisComputerUsedIn ?? (cloudUsedIn && repositories?.data ? usedInChoices(repositories.data, cloudUsedIn, included) : []),
    [thisComputerUsedIn, cloudUsedIn, included, repositories?.data]);
  const repoData = thisComputerUsedIn ?? repositories?.data;
  const repoError = thisComputerUsedIn ? null : repositories?.error ?? null;
  const usedInText = thisComputerUsedIn ? usedInChoicesSummary(thisComputerUsedIn, newRepositories !== false) : usedInSummary(cloudUsedIn ?? [], included);
  const matchingRepos = repoQuery.trim() ? repoChoices.filter((choice) => choice.label.toLowerCase().includes(repoQuery.trim().toLowerCase())) : repoChoices;
  const account = oauth && repository && row.storage === "cloud" ? repositoryAccountChoice(row.cloud, repository) : null;
  // The person's own accounts on a Zeros server, or a This computer server's in the local store, once there is one.
  const accountList = !oauth || !actions.accounts ? null : row.storage === "cloud" ? row.cloud?.accounts ?? null : localAccounts?.accounts ?? null;
  const ownAccounts = accountList?.length ? accountList : null;
  const accountChoices = row.storage === "cloud" ? row.cloud?.accountRepositories ?? [] : localAccounts?.accountRepositories ?? [];
  const accountRepositories = row.storage === "cloud" ? repositories : localAccounts ? { data: localAccounts.repositories, error: null } : undefined;
  // Where the server is used, for the Default's "used in …" (Cust-MCP-Drawer #1): a Zeros server's
  // Used in by repository, This computer's by its repositories here, matched by name.
  const accountUsedIn = useMemo(() => {
    if (cloudUsedIn !== null) return repositories?.data ? repoChoices.filter((choice) => choice.used).map((choice) => ({ value: choice.repository, label: choice.label })) : undefined;
    if (thisComputerUsedIn && localAccounts) {
      const used = new Set(thisComputerUsedIn.filter((choice) => choice.used).map((choice) => choice.label));
      return localAccounts.repositories.filter((repository) => used.has(repository.label));
    }
    return undefined;
  }, [cloudUsedIn, repositories?.data, repoChoices, thisComputerUsedIn, localAccounts]);
  // The move waits for an inline confirm; null when none is open.
  const [confirmMove, setConfirmMove] = useState<boolean | null>(null);
  const [moving, setMoving] = useState(false);
  // Moving here, a Myself server's stored secrets are typed again (D76).
  const secretFields = useMemo(() => confirmMove === true ? cloudSecretFields(row) : [], [confirmMove, row]);
  const [secretValues, setSecretValues] = useState<Record<string, string>>({});
  const typedSecrets = secretFields.length ? cloudSecretChanges(secretFields, secretValues) : undefined;
  // The name is taken where it goes: it moves under a new one (D29).
  const takenNames = useMemo(() => serverNames(moveDestination?.servers ?? []), [moveDestination]);
  const clash = confirmMove === null || !moveDestination ? null : moveNameClash(row.server, moveDestination.servers);
  const [newName, setNewName] = useState<string | null>(null);
  const renameTo = clash ? newName ?? suggestedMoveName(asString(row.server.name), confirmMove === true, takenNames) : null;
  const renameError = renameTo === null ? null : moveNameError(renameTo, takenNames);
  const confirm = confirmMove === null ? null : moveConfirmText(row.server, confirmMove, {
    secrets: secretFields.map((field) => field.label),
    ...(clash && moveDestination ? { rename: { place: moveDestination.place, taken: clash } } : {}),
  });
  const closeConfirm = () => { setConfirmMove(null); setSecretValues({}); setNewName(null); };
  const move = async (toThisComputer: boolean) => {
    if (!actions.onMove || typedSecrets === null || renameError) return;
    setMoving(true);
    try { await (renameTo === null ? actions.onMove(toThisComputer, typedSecrets) : actions.onMove(toThisComputer, typedSecrets, renameTo.trim())); }
    finally { setMoving(false); closeConfirm(); }
  };

  // Sign-in edge cases (Cust-MCP-Signin-2). D33: a client identity saved in
  // place signs in once the saved server comes back with it.
  const needsClient = oauth && row.status.action === "connect" && row.status.signIn === "client";
  const [signInWhenSaved, setSignInWhenSaved] = useState<string | null>(null);
  const saveClientIdentity = async (draft: Draft) => {
    const saved = await actions.onSaveConnection(draft);
    if (saved) setSignInWhenSaved(signature);
    return saved;
  };
  useEffect(() => {
    if (signInWhenSaved === null || signInWhenSaved === signature) return;
    setSignInWhenSaved(null);
    actions.onSignIn();
  }, [signature, signInWhenSaved, actions]);
  // D34: a provider that allows sign-in only on localhost. A Myself server
  // can stay on this computer instead, through the same move (and its keys, D76).
  const cloudSignInRefused = oauth && row.storage === "cloud" && row.status.action === "connect" && row.status.signIn === "redirect";
  const [refusalDismissed, setRefusalDismissed] = useState(false);
  const canKeepHere = cloudSignInRefused && !!placement && !placement.checked && !!actions.onMove;
  const keepHere = () => {
    if (cloudSecretFields(row).length) { setRefusalDismissed(true); setConfirmMove(true); }
    else void move(true);
  };

  // Used in (D45, D85). An admin's sits in the first card, under the
  // switches for everyone (Cust-MCP-Roles #1); others get their own section.
  const usedInRow = usedIn ? (
    <SettingsRow label="Used in" hint={!usedInEditable ? "Set by whoever manages it" : shared ? "Shared for these repositories"
      : newRepositories === false ? "Only these repositories" : "Turn it off for single repositories"}>
      <Popover>
        <PopoverTrigger asChild>
          <Button variant="secondary" size="compact" aria-label={`Used in: ${usedInText}`} className="max-w-56">
            <span className="min-w-0 truncate">{usedInText}</span>
            <ChevronDown aria-hidden="true" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" size="md" className="flex max-h-96 flex-col gap-2" data-mcp-used-in="">
          <p className="text-fg3 m-0 px-0.5 text-3xxs leading-4" data-mcp-used-in-title="">{`Use ${name} in`}</p>
          {repoError && !repoData ? <MessageRow tone="error" role="alert" flush>{repoError}</MessageRow>
            : !repoData ? (
              <div aria-busy="true" className="flex flex-col">
                {["46%", "34%"].map((width) => (
                  <div key={width} aria-hidden className="flex h-8 items-center"><SkeletonLine style={{ width }} /></div>
                ))}
              </div>
            ) : (
              <>
                {repoChoices.length >= TOOL_SEARCH_FROM ? (
                  <Input aria-label="Search repositories" placeholder="Search repositories" value={repoQuery}
                    onChange={(event) => { setRepoQuery(event.target.value); setRepoLimit(TOOL_PAGE); }}
                    className="text-fg1 font-sans text-xs" spellCheck={false} />
                ) : null}
                <ul aria-label={`Use ${name} in`} className="m-0 flex list-none flex-col p-0">
                  {matchingRepos.slice(0, repoLimit).map((choice) => (
                    <li key={choice.repository} className="flex min-h-8 items-center">
                      <Checkbox checked={choice.used} disabled={!usedInEditable || busy}
                        onChange={() => actions.onUsedIn?.(choice.repository, !choice.used)} label={choice.label} />
                    </li>
                  ))}
                  {repoChoices.length === 0 ? <li className="text-fg3 text-3xxs leading-4">No repositories yet.</li>
                    : matchingRepos.length === 0 ? <li className="text-fg3 text-3xxs leading-4">No repositories match.</li> : null}
                </ul>
                {matchingRepos.length > repoLimit ? (
                  <Button variant="ghost" size="compact" className="self-start" onClick={() => setRepoLimit((limit) => limit + TOOL_PAGE)}>
                    {`Show ${Math.min(TOOL_PAGE, matchingRepos.length - repoLimit)} more`}
                  </Button>
                ) : null}
                {newRepositories !== null ? (
                  <>
                    <Separator surface="floating" />
                    <div className="flex min-h-8 items-center" data-mcp-used-in-new="">
                      <Checkbox checked={newRepositories} disabled={!usedInEditable || busy || !actions.onUsedInNew}
                        onChange={() => actions.onUsedInNew?.(!newRepositories, repoChoices.filter((choice) => choice.used).map((choice) => choice.repository))}
                        label="New repositories" />
                    </div>
                  </>
                ) : null}
              </>
            )}
        </PopoverContent>
      </Popover>
    </SettingsRow>
  ) : null;
  const usedInFirst = memberUse && row.canEdit;
  // When the tools were read, shown in place of their count.
  const now = useMemo(() => Date.now(), [toolsUpdatedAt]); // eslint-disable-line react-hooks/exhaustive-deps
  const toolsUpdated = toolsUpdatedText(toolsUpdatedAt, now);
  // What an organization server's tool limits mean, where they apply
  // (Cust-MCP-Roles #1 for admins, #2 for members).
  const toolNote = !shared || !toolControls ? null
    : member ? ownRulesEditable ? "Admins set the most it can do. You can make it stricter." : "Set by admins"
      : "The most members get; they can make it stricter";

  // Edit is its own step (Cust-MCP-Edit-flows): Cancel drops the draft,
  // a saved draft returns to the details.
  const [editing, setEditing] = useState(false);
  const stopEditing = () => { setEditing(false); setConnection(initial); setFormError(null); };
  const save = async () => {
    const draft = usableConnectionDraft(connection);
    // Myself and organization servers also run in cloud chats (D19, D77).
    const error = mcpDraftError(draft, undefined, { cloud: row.storage === "cloud", previous: row.server });
    if (error) { setFormError(error); return; }
    setFormError(null);
    setSaving(true);
    try {
      // A logo alone never saves the definition, so running chats go on.
      const saved = !dirty || await actions.onSaveConnection(draft);
      if (saved && (!logoChanged || await actions.onSetLogo?.(connection.logo ?? null, draft.name.trim()))) setEditing(false);
    } finally { setSaving(false); }
  };

  // Sign out of the only account asks first (Cust-MCP-Accounts #2): agents
  // lose its tools until someone signs in again. The server stays.
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const onlyAccount = (row.cloud?.accounts?.length ?? 0) <= 1;
  const accountAction = signingIn ? (
    <Button variant="secondary" size="compact" onClick={actions.onCancelSignIn}>Cancel</Button>
  ) : row.status.label === "Connected" ? (
    actions.onSignOut && !confirmSignOut ? <Button variant="secondary" size="compact" disabled={signInWaiting || busy} onClick={() => setConfirmSignOut(true)}>Sign out</Button> : null
  ) : (
    <Button variant="secondary" size="compact" disabled={signInWaiting || busy || !enabled} onClick={actions.onSignIn}>
      {row.status.tone === "error" ? "Reconnect" : row.status.signIn === "expired" ? "Sign in again" : "Sign in"}
    </Button>
  );

  const readOnly = row.storage === "found" || row.storage === "inherited";
  // Reconnect: signs in again for a sign-in server, otherwise asks the
  // gateway to connect again (Cust-MCP-Accounts ··· menu).
  const reconnect = locked ? undefined : oauth ? (row.status.label === "Connected" ? actions.onSignIn : undefined) : actions.onRetry;
  const copyConfiguration = async () => {
    if (await copyToClipboardWithFallback(mcpConfigurationText(row.server))) toast.success("Configuration copied");
    else toast.error("Couldn’t copy the configuration.");
  };
  // Open logs for a Zeros server reads a connected cloud workspace (U11); it closes with another server.
  const cloudLogsShown = row.storage === "cloud" && !!cloudLogs?.places.length;
  const [logsOf, setLogsOf] = useState<string | null>(null);
  const logsOpen = cloudLogsShown && logsOf === row.key;
  const statusText = signingIn ? waitingForCode ? "Waiting for the code…" : "Waiting for the browser…" : statusLine(row);
  const problem = row.tone === "warning" || row.tone === "error";
  // Saved without sign-in, and its check says it needs one: Sign in switches
  // it to sign-in, then signs in. Only those who may change it can.
  const switchToSignIn = !readOnly && switchesToSignIn(row);
  const statusHint = switchToSignIn && !row.canEdit ? `Ask an admin of ${organizationName ?? "your organization"} to turn on sign-in.`
    : row.detail ?? row.status.hint ?? undefined;
  const statusAction = switchToSignIn ? row.canEdit ? (
    <Button variant="secondary" size="compact" disabled={!!locked || busy || signInWaiting || !enabled} onClick={actions.onSignIn}>Sign in</Button>
  ) : null : actions.onCheck && (!command || problem) ? (
    <Button variant="secondary" size="compact" loading={checking} disabled={busy || !enabled} onClick={actions.onCheck}>
      {row.status.tone === "error" ? "Check again" : "Check connection"}
    </Button>
  ) : row.status.tone === "error" && actions.onRetry && !oauth ? (
    <Button variant="secondary" size="compact" disabled={busy} onClick={actions.onRetry}><RefreshCw aria-hidden="true" />Retry</Button>
  ) : null;
  // The steps of a connection, while signing in or after a failed check
  // (Cust-MCP-Signin #4, Cust-MCP-Add-flows #3), replace the status card.
  const steps = connectionSteps({ result: lastCheck, oauth, signingIn, waitingForCode });
  const retry = actions.onCheck ?? actions.onRetry;
  // A failed check's Server card (Cust-MCP-Signin #4): its address and sign-in
  // fixed in place. Retry saves a change first, then checks the saved server.
  const serverFix = !!steps && !signingIn && !command && editable && !removed;
  const serverDirty = serverFix && dirty;
  const [retryWhenSaved, setRetryWhenSaved] = useState<string | null>(null);
  useEffect(() => {
    if (retryWhenSaved === null || retryWhenSaved === signature) return;
    setRetryWhenSaved(null);
    retry?.();
  }, [signature, retryWhenSaved, retry]);
  const retryConnection = async () => {
    if (!serverDirty) { retry?.(); return; }
    const draft = usableConnectionDraft(connection);
    const error = mcpDraftError(draft, undefined, { cloud: row.storage === "cloud", previous: row.server });
    if (error) { setFormError(error); return; }
    setFormError(null);
    setSaving(true);
    try { if (await actions.onSaveConnection(draft)) setRetryWhenSaved(signature); }
    finally { setSaving(false); }
  };
  // While it connects, can't connect, needs a client identity or can't sign in
  // from Zeros cloud, the drawer holds only that and Metadata
  // (Cust-MCP-Signin #4, Signin-2 #1–#2, Cust-MCP-Add-flows #3).
  const clientFix = needsClient && !readOnly && !signingIn;
  const refusal = cloudSignInRefused && !refusalDismissed;
  const focused = !!steps || clientFix || refusal;
  // A command server's state is its header pill; the card says only a problem.
  const showStatus = !focused && (signingIn || (command ? problem : row.tone !== "success" || !!statusAction));
  const accountText = signingIn ? "Finish signing in in your browser." : row.status.label === "Connected" ? "Signed in"
    : signInWaiting ? "Waiting for another sign-in" : row.status.signIn === "expired" ? "Sign-in expired" : "Not signed in";

  if (editing && editable) {
    return (
      <>
        <SideDrawerHeader onBack={stopEditing} title={(
          <span className="flex min-w-0 items-center gap-2">
            <McpLogo server={row.server} size="row" custom={savedLogo} />
            <span className="min-w-0 truncate">{`Edit ${name}`}</span>
          </span>
        )} />
        <SideDrawerBody>
          <section aria-label="Connection" className="flex flex-col gap-4">
            <McpConnectionForm value={connection} onChange={setConnection} legacyTransport={transportOf(row.server)} savedClientSecret
              disabled={saving || busy} secretsHere={row.storage !== "cloud"} callbackUrl={callbackUrl}
              savedLogo={savedLogo} logoChangeable={!!actions.onSetLogo} />
            {formError ? <MessageRow tone="error" role="alert" flush>{formError}</MessageRow> : null}
          </section>
        </SideDrawerBody>
        <SideDrawerFooter>
          <Button variant="ghost" disabled={saving} onClick={stopEditing}>Cancel</Button>
          {/* Save is always offered (Cust-MCP-Edit-flows #1); with nothing changed it just returns. */}
          <Button variant="primary" loading={saving} onClick={() => { if (dirty || logoChanged) void save(); else stopEditing(); }}>Save</Button>
        </SideDrawerFooter>
      </>
    );
  }

  const title = (
    <span className="flex min-w-0 items-center gap-2">
      <McpLogo server={row.server} size="row" custom={savedLogo} />
      <span className="min-w-0 truncate">{name}</span>
    </span>
  );
  const metadata = (
    <Section title="Metadata">
      <dl className={cn("m-0 flex flex-col divide-y", SETTINGS_CARD_LIST_CLS)}>
        {mcpServerMetadata(row.server, row.source, row, organizationName)
          // The Command card shows the command already; a removed server
          // keeps only what it was, not where it pointed (Cust-MCP-Roles #3).
          .filter((fact) => !(command && !removed && fact.label === "Command") && !(removed && (fact.label === "URL" || fact.label === "Command")))
          .map((fact) => removed && fact.label === "Available to" ? { ...fact, value: "Nobody" } : fact)
          .map((fact) => (
            <div key={fact.label} className="flex min-h-10 min-w-0 items-center justify-between gap-4">
              <dt className="text-fg3 shrink-0 text-xs leading-4.5">{fact.label}</dt>
              <dd className={cn("text-fg2 m-0 min-w-0 text-right text-xs leading-4.5 break-all", fact.mono && "font-mono")}>{fact.value}</dd>
            </div>
          ))}
      </dl>
    </Section>
  );

  if (removed) {
    // Cust-MCP-Roles #3: nothing to change or sign in to; agents stop using
    // it in new chats.
    return (
      <>
        <SideDrawerHeader title={title} status={<Badge variant="neutral" className="font-normal" data-mcp-status="">Removed</Badge>} />
        <SideDrawerBody>
          <SettingsList>
            <MessageRow tone="neutral" role="status" flush>{`An admin removed ${name}. Agents stop using it in new chats.`}</MessageRow>
          </SettingsList>
          {metadata}
        </SideDrawerBody>
      </>
    );
  }

  return (
    <>
      <SideDrawerHeader
        title={title}
        status={(
          <Badge variant="neutral" className="font-normal" data-mcp-status="">
            {STATUS_DOT[signingIn ? "warning" : row.tone] ? <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", STATUS_DOT[signingIn ? "warning" : row.tone])} /> : null}
            {signingIn ? "Connecting" : shared && row.canEdit && row.tone === "success" ? "Shared" : statusPill(row)}
          </Badge>
        )}
        actions={readOnly ? undefined : (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <IconButton label={`More for ${name}`}><Ellipsis /></IconButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {editable ? <DropdownMenuItem disabled={busy || signingIn} onSelect={() => setEditing(true)}>Edit</DropdownMenuItem> : null}
              {reconnect ? <DropdownMenuItem disabled={busy || signingIn || signInWaiting || !enabled} onSelect={reconnect}>Reconnect</DropdownMenuItem> : null}
              <DropdownMenuItem onSelect={() => void copyConfiguration()}>Copy configuration</DropdownMenuItem>
              {actions.onOpenLogs ? <DropdownMenuItem onSelect={actions.onOpenLogs}>Open logs</DropdownMenuItem>
                : cloudLogsShown ? <DropdownMenuItem onSelect={() => setLogsOf(row.key)}>Open logs</DropdownMenuItem> : null}
              {editable ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" disabled={busy || signingIn} onSelect={actions.onRemove}>{`Remove ${name}`}</DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      />
      <SideDrawerBody>
        {showStatus ? (
          <section aria-label="Status">
            <SettingsList>
              <SettingsRow
                // An error leads with its red mark; the words stay plain beside it (Cust-MCP-States #4).
                {...(!signingIn && row.tone === "error" ? { leading: <CircleAlert aria-hidden="true" data-mcp-status-icon="" className="text-red-text size-3.5 shrink-0" /> } : {})}
                label={<span role="status" className={!signingIn && row.tone === "error" ? undefined : STATUS_TEXT[signingIn ? "warning" : row.tone]}>{statusText}</span>}
                hint={statusHint}>
                {statusAction}
              </SettingsRow>
              {row.startFailure && !signingIn ? (
                // The command and its last output before it stopped (Cust-MCP-States #4).
                <pre data-mcp-log="" className={cn(LOG_CLS, "mb-3")}>
                  {[`$ ${endpointSummary(row.server)}`, ...row.startFailure.lines].join("\n")}
                </pre>
              ) : null}
            </SettingsList>
          </section>
        ) : null}

        {logsOpen && cloudLogs ? <CloudLogsSection logs={cloudLogs} onClose={() => setLogsOf(null)} /> : null}

        {steps ? (
          // Retry sits beside the title (Cust-MCP-Signin #4).
          <Section title={signingIn ? "Connecting" : "Connection"}
            action={!signingIn && retry ? (
              <Button variant="secondary" size="compact" loading={checking || saving} disabled={busy || !enabled} onClick={() => void retryConnection()}>
                <RefreshCw aria-hidden="true" />Retry
              </Button>
            ) : undefined}>
            <div className={STEPS_CARD_CLS}>
              <ol className="m-0 flex list-none flex-col p-0">
                {steps.map((step) => (
                  <li key={step.id} data-step={step.state} className="text-fg2 flex min-h-7 items-center gap-2.5 text-xs leading-4.5">
                    {STEP_ICON[step.state]}{step.label}
                  </li>
                ))}
              </ol>
              {!signingIn && lastCheck?.message ? <p data-mcp-check-log="" className={LOG_CLS}>{lastCheck.message}</p> : null}
              {signingIn ? (
                <div className="flex items-center justify-end gap-2">
                  <Button variant="ghost" size="compact" onClick={actions.onCancelSignIn}>Cancel</Button>
                  {actions.onOpenBrowserAgain ? (
                    <Button variant="secondary" size="compact" onClick={actions.onOpenBrowserAgain}><ExternalLink aria-hidden="true" />Open browser again</Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          </Section>
        ) : null}

        {serverFix ? (
          // The address and sign-in, fixed in place; Retry saves them.
          <Section title="Server">
            <SettingsList>
              <SettingsRow label="URL" htmlFor={`server-url-${row.key}`} hint={serverUrlHint(lastCheck) ?? undefined}>
                <Input id={`server-url-${row.key}`} value={connection.draft.url} disabled={saving || busy} spellCheck={false} autoComplete="off"
                  onChange={(event) => setConnection({ ...connection, draft: { ...connection.draft, url: event.target.value } })}
                  className="text-fg1 w-60 font-mono text-xs" />
              </SettingsRow>
              <SettingsRow label="Sign-in">
                <SegmentedControl aria-label="Sign-in" value={connection.draft.auth} options={SIGN_IN_OPTIONS} disabled={saving || busy}
                  onValueChange={(auth) => setConnection({ ...connection, draft: { ...connection.draft, auth } })} />
              </SettingsRow>
            </SettingsList>
            {formError ? <MessageRow tone="error" role="alert" flush>{formError}</MessageRow> : null}
          </Section>
        ) : null}

        {locked && row.storage === "cloud" ? <MessageRow tone="neutral" flush>{locked}</MessageRow> : null}

        {refusal ? (
          // D34 (Cust-MCP-Signin-2 #2): one warning, and staying on this computer where a Myself server can.
          <WarningCallout label="Sign-in not allowed from Zeros cloud" data-mcp-cloud-sign-in="" actions={canKeepHere ? (
            <>
              <Button variant="ghost" size="compact" disabled={moving} onClick={() => setRefusalDismissed(true)}>Cancel</Button>
              <Button variant="primary" size="compact" loading={moving} disabled={busy || signingIn || !!placement?.lock} onClick={keepHere}>Keep on this computer</Button>
            </>
          ) : undefined}>
            {`${name} only allows sign-in on this computer, so cloud chats can’t use it.`}
            {canKeepHere && placement?.lock ? <span className="text-fg3 block text-3xxs leading-4">{placement.lock}</span> : null}
          </WarningCallout>
        ) : null}

        {clientFix ? (
          // D33 (Cust-MCP-Signin-2 #1): one warning in place of the status.
          <>
            <WarningCallout label="Needs a client identity" data-mcp-client-identity="">
              {row.canEdit ? `${name} needs an OAuth app you create on its site. Add its client ID to sign in.`
                : `${name} needs an OAuth app. Ask an admin of ${organizationName ?? "your organization"} to add its client ID.`}
            </WarningCallout>
            {row.canEdit ? (
              <ClientIdentityFix row={row} callbackUrl={callbackUrl}
                disabled={!!locked || busy || signInWaiting || !enabled} onSave={saveClientIdentity} />
            ) : null}
          </>
        ) : null}

        {focused ? null : readOnly ? (
          <Section title="Read-only">
            <SettingsList>
              <SettingsRow label={row.source}>
                {actions.onAddToMine ? <Button variant="secondary" size="compact" disabled={busy} onClick={actions.onAddToMine}>Add to mine</Button> : null}
              </SettingsRow>
            </SettingsList>
          </Section>
        ) : (
          <section aria-label="Use">
            <SettingsList>
              {memberUse ? (
                <>
                  {/* Everyone, admins included, has their own Use; an admin's
                      Share with members sits under it (Q5 A, D82 A). */}
                  <SettingsRow {...(fixedOn ? {} : { htmlFor: `use-${row.key}` })} label={`Use ${name}`}
                    hint={required && !row.canEdit ? "Required by admins"
                      : !enabled && !row.canEdit ? "An admin turned it off for everyone."
                        : row.offByCopy ? `Off for you while your own ${name} is off`
                          : row.memberOff ? "Off for you" : row.canEdit ? "For your own chats" : "Agents get its tools in new chats"}>
                    {fixedOn ? (
                      // Admins require it (Cust-MCP-Roles #2): a fixed On, not a switch that never moves.
                      <span className="text-fg2 inline-flex items-center gap-1 text-xs leading-4.5" data-mcp-required="">
                        <Lock aria-hidden="true" className="size-3.5" />On
                      </span>
                    ) : (
                      <Switch id={`use-${row.key}`} aria-label={`Use ${name}`} checked={!row.memberOff} disabled={!!locked || !!row.notRunning || busy || signingIn || !enabled || required || !!row.offByCopy}
                        onCheckedChange={actions.onUse} />
                    )}
                  </SettingsRow>
                  {row.canEdit ? (
                    <SettingsRow htmlFor={`share-${row.key}`} label="Share with members"
                      hint={enabled ? `Everyone in ${organizationName ?? "your organization"} gets it in new chats` : "Off for everyone"}>
                      <Switch id={`share-${row.key}`} aria-label={`Share ${name} with everyone`} checked={enabled} disabled={!editable || busy || signingIn}
                        onCheckedChange={actions.onToggle} />
                    </SettingsRow>
                  ) : null}
                  {row.canEdit && row.cloud?.required !== undefined && actions.onRequired ? (
                    <SettingsRow htmlFor={`members-off-${row.key}`} label="Members can turn it off" hint="Off: it’s required, members can’t turn it off">
                      <Switch id={`members-off-${row.key}`} aria-label={`Members can turn ${name} off`} checked={!required} disabled={!editable || busy || signingIn}
                        onCheckedChange={(membersCanTurnOff) => actions.onRequired?.(!membersCanTurnOff)} />
                    </SettingsRow>
                  ) : null}
                  {usedInFirst ? usedInRow : null}
                </>
              ) : (
                <SettingsRow htmlFor={`use-${row.key}`} label={`Use ${name}`} hint={enabled ? "Agents get its tools in new chats" : "Off"}>
                  {/* Lost access to its repository: kept, not running, its switch greyed (Cust-MCP-Repo-view #5). */}
                  <Switch id={`use-${row.key}`} aria-label={`Use ${name}`} checked={enabled} disabled={!editable || !!row.notRunning || busy || signingIn}
                    onCheckedChange={actions.onToggle} />
                </SettingsRow>
              )}
              {placement && actions.onMove ? (
                <SettingsRow label="This computer only"
                  hint={placement.lock ?? (confirmMove !== null ? (placement.checked ? "Was on" : "Was off")
                    : placement.checked ? "Cloud chats and your other computers don’t get it" : "Off: runs here and in your cloud chats")}>
                  {/* What the server is keeps it here for good: a lock, not a checkbox (Cust-MCP-Repos #2, Cust-MCP-States #4). */}
                  {placement.fixed ? <Lock role="img" aria-label="This computer only, locked" data-mcp-placement-locked="" className="text-fg3 size-3.5 shrink-0" /> : (
                    <Checkbox
                      aria-label="This computer only"
                      checked={confirmMove ?? placement.checked}
                      disabled={!!placement.lock || moving || busy || signingIn}
                      onChange={() => { if (confirmMove === null) setConfirmMove(!placement.checked); else closeConfirm(); }}
                    />
                  )}
                </SettingsRow>
              ) : null}
              {placement && actions.onMove && confirm ? (
                <div role="group" aria-label={confirm.title} className="flex flex-col gap-2">
                  <p className="text-fg2 m-0 text-xs leading-4.5">{confirm.body}</p>
                  {renameTo !== null ? (
                    <div className="flex flex-col gap-1">
                      <Input aria-label="New name" value={renameTo} disabled={moving} spellCheck={false} autoComplete="off"
                        aria-invalid={!!renameError}
                        onChange={(event) => setNewName(event.target.value)}
                        className="text-fg1 font-sans text-xs" />
                      {renameError ? <p role="alert" className="text-red-text m-0 text-3xxs leading-4">{renameError}</p> : null}
                    </div>
                  ) : null}
                  {secretFields.map((field) => {
                    const fieldId = cloudSecretFieldId(field);
                    return (
                      <div key={fieldId} className="flex flex-col gap-1">
                        <label htmlFor={`${row.key}-secret-${fieldId}`} className={cn("text-fg2 min-w-0 truncate text-3xxs leading-4", field.name && "font-mono")}>{field.label}</label>
                        <Input id={`${row.key}-secret-${fieldId}`} type="password" autoComplete="new-password" spellCheck={false}
                          value={secretValues[fieldId] ?? ""} disabled={moving}
                          onChange={(event) => { const value = event.target.value; setSecretValues((values) => ({ ...values, [fieldId]: value })); }}
                          className="text-fg1 font-sans text-xs" />
                      </div>
                    );
                  })}
                  <div className="flex items-center justify-end gap-2">
                    <Button variant="ghost" size="compact" disabled={moving} onClick={closeConfirm}>Cancel</Button>
                    <Button variant="primary" size="compact" loading={moving} disabled={busy || signingIn || !!placement.lock || typedSecrets === null || !!renameError}
                      onClick={() => void move(confirmMove!)}>{confirm.action}</Button>
                  </div>
                </div>
              ) : null}
            </SettingsList>
          </section>
        )}

        {oauth && !readOnly && !focused ? (
          // An organization server: each member signs in with their own
          // account. Admins read that (Cust-MCP-Roles #1) and sign in only
          // while they aren't; members manage theirs (Cust-MCP-Roles #2).
          <Section title={ownAccounts ? (member ? (ownAccounts.length > 1 ? "Your accounts" : "Your account") : "Accounts") : !shared ? "Account" : member ? "Your account" : "Accounts"}
            meta={ownAccounts && !member ? String(ownAccounts.length) : undefined}
            hint={member ? "Each member signs in with their own account." : undefined}>
            <SettingsList>
              {shared && !member ? (
                <SettingsRow label="Each member signs in" hint={`With their own ${name} account`}>
                  <Badge variant="neutral" className="font-normal" data-mcp-each-member="">Required</Badge>
                </SettingsRow>
              ) : null}
              {ownAccounts && !signingIn ? null : shared && !member && !signingIn && row.status.label === "Connected" ? null : (
                <SettingsRow label={accountText}>
                  {!signingIn && actions.onSignInWithoutBrowser && row.status.action === "connect" ? (
                    <Button variant="ghost" size="compact" disabled={signInWaiting || busy || !enabled} onClick={actions.onSignInWithoutBrowser}>Without a browser</Button>
                  ) : null}
                  {accountAction}
                </SettingsRow>
              )}
              {ownAccounts && actions.accounts ? (
                <McpAccountsList name={name} accounts={ownAccounts} chosen={accountChoices}
                  {...(accountRepositories ? { repositories: accountRepositories } : {})} {...(accountUsedIn ? { usedIn: accountUsedIn } : {})} disabled={!!locked || busy || signInWaiting || !enabled} signingIn={signingIn}
                  waitingFor={signInWaiting ? signInWaitingFor : null} ownSignIn={member} actions={actions.accounts} />
              ) : confirmSignOut && actions.onSignOut && row.status.label === "Connected" && !signingIn ? (
                <div role="group" aria-label={`Sign out of ${name}?`} className="flex flex-col gap-2 py-3">
                  <p className="text-fg2 m-0 text-xs leading-4.5">
                    {onlyAccount ? `This is ${name}’s only account. ` : ""}Agents lose its tools until you sign in again.
                  </p>
                  <div className="flex items-center justify-end gap-2">
                    <Button variant="ghost" size="compact" onClick={() => setConfirmSignOut(false)}>Cancel</Button>
                    <Button variant="destructive" size="compact" disabled={signInWaiting || busy}
                      onClick={() => { setConfirmSignOut(false); actions.onSignOut?.(); }}>Sign out</Button>
                  </div>
                </div>
              ) : null}
              {account && repository ? (
                <SettingsRow htmlFor={`account-${row.key}`} label={`In ${repository}`}>
                  <Select value={account.selected} disabled={!!locked || busy || signingIn || !actions.onRepositoryAccount}
                    onValueChange={(value) => { if (value !== account.selected) actions.onRepositoryAccount?.(value); }}>
                    <SelectTrigger id={`account-${row.key}`} size="compact" aria-label={`Account in ${repository}`}><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {account.accounts.map((option) => <SelectItem key={option.id} value={option.id}>{option.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </SettingsRow>
              ) : null}
            </SettingsList>
          </Section>
        ) : null}

        {usedIn && !usedInFirst && !focused ? (
          <Section title="Repositories">
            <SettingsList>
              {usedInRow}
            </SettingsList>
          </Section>
        ) : null}

        {command && !focused ? (
          <Section title="Command">
            <dl className={cn("m-0 flex flex-col divide-y", SETTINGS_CARD_LIST_CLS)}>
              {command.map((fact) => (
                <div key={fact.label} className="flex min-h-10 min-w-0 items-center justify-between gap-4">
                  <dt className="text-fg3 flex shrink-0 flex-col gap-0.5 text-xs leading-4.5">
                    {fact.label}
                    {fact.hint ? <span className="text-3xxs leading-4">{fact.hint}</span> : null}
                  </dt>
                  <dd className={cn("text-fg2 m-0 min-w-0 text-right text-xs leading-4.5 break-all", fact.mono && "font-mono")}>{fact.value}</dd>
                </div>
              ))}
            </dl>
          </Section>
        ) : null}

        {!readOnly && !focused && !(command && !toolsShown) ? (
          // Tools (Cust-MCP-States #1): one card with search and Refresh on
          // top, the group defaults with their counts, then each tool and
          // "Show N more". Until it connects the section says when they
          // appear; a server that needs sign-in shows none, even from an
          // earlier check. A command's tools load when a chat starts it, so it
          // has no Tools card until then (Cust-MCP-States #4, Repos #2).
          <Section title="Tools"
            meta={!toolsShown ? undefined : toolNote && !member ? toolNote : toolsUpdated ?? toolText(toolList.length)}
            hint={toolsShown && toolNote && member ? toolNote : undefined}>
            {!toolsShown ? (
              <SettingsList>
                <SettingsRow label={<span className="text-fg3">{!enabled ? "Tools appear when it’s on and connected." : "Tools appear after it connects."}</span>} />
              </SettingsList>
            ) : (
              <>
                {!toolControls ? <p className="text-fg3 m-0 -mt-1 px-0.5 text-3xxs leading-4">Tool limits aren’t supported here yet.</p> : null}
                <div className={TOOLS_CARD_CLS}>
                  {toolList.length > TOOL_FIRST || actions.onRefreshTools ? (
                    <div className="flex items-center gap-2 py-2.5">
                      {toolList.length > TOOL_FIRST ? (
                        <InputGroup className="min-w-0 flex-1">
                          <InputGroupAddon><Search aria-hidden="true" /></InputGroupAddon>
                          <InputGroupInput aria-label="Search tools" placeholder={`Search ${toolList.length} tools`} value={toolQuery}
                            onChange={(event) => { setToolQuery(event.target.value); setToolLimit(TOOL_FIRST); }}
                            spellCheck={false} autoComplete="off" />
                        </InputGroup>
                      ) : <span className="flex-1" />}
                      {actions.onRefreshTools ? (
                        <Button variant="ghost" size="compact" loading={checking} disabled={busy || !enabled} onClick={actions.onRefreshTools}>
                          <RefreshCw aria-hidden="true" />Refresh
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                  {toolControls && toolRules && actions.onToolGroupChange ? (
                    <div role="group" aria-label="Tool groups" className="divide-border1 flex flex-col divide-y">
                      {TOOL_GROUPS.map(({ group, label }) => {
                        const count = toolList.filter((tool) => readOnlySet.has(tool) === (group === "read_only")).length;
                        const mode = toolRules.defaults?.[group] ?? "allow";
                        // U9: where the control plane keeps a member's own rules, they
                        // choose within the admins' level, which shows beside the count.
                        if (ownRulesEditable) return (
                          <SettingsRow key={group} label={label}
                            hint={mode === "allow" ? toolText(count) : `${toolText(count)} · ${mode === "ask" ? "Admins allow Ask at most" : "Admins turned these off"}`}>
                            <SegmentedControl
                              aria-label={label}
                              value={stricterMode(mode, ownRules?.defaults?.[group] ?? "allow")}
                              options={cappedToolOptions(toolOptions, mode)}
                              disabled={ownRulesDisabled}
                              onValueChange={(value) => actions.onMemberToolRules?.(withMemberGroupMode(ownRules, group, value, mode))}
                            />
                          </SettingsRow>
                        );
                        return (
                          <SettingsRow key={group} label={label} hint={toolText(count)}>
                            {member ? <LockedMode mode={mode} /> : (
                              <SegmentedControl
                                aria-label={label}
                                value={mode}
                                options={toolOptions}
                                disabled={!editable || busy}
                                onValueChange={(value) => actions.onToolGroupChange?.(group, value)}
                              />
                            )}
                          </SettingsRow>
                        );
                      })}
                    </div>
                  ) : null}
                  <ul aria-label="Tools" className={TOOLS_LIST_CLS}>
                    {shownTools.map((tool) => {
                      const readOnly = readOnlySet.has(tool), admins = toolModeOf(row.server, tool, readOnly);
                      return (
                        <li key={tool} className="flex min-h-10 items-center justify-between gap-4">
                          <span className="text-fg1 min-w-0 truncate text-xs leading-4.5" title={tool}>{toolLabel(tool)}</span>
                          {!toolControls ? null : ownRulesEditable ? (
                            <SegmentedControl
                              aria-label={toolLabel(tool)}
                              value={stricterMode(admins, memberModeOf(ownRules, tool, readOnly))}
                              options={cappedToolOptions(toolOptions, admins)}
                              disabled={ownRulesDisabled}
                              onValueChange={(value) => actions.onMemberToolRules?.(withMemberToolMode(ownRules, tool, readOnly, value, admins))}
                            />
                          ) : member ? <LockedMode mode={admins} /> : (
                            <SegmentedControl
                              aria-label={toolLabel(tool)}
                              value={admins}
                              options={toolOptions}
                              disabled={!editable || busy}
                              onValueChange={(value) => actions.onToolChange(tool, value)}
                            />
                          )}
                        </li>
                      );
                    })}
                    {shownTools.length === 0 ? <li className="text-fg3 text-3xxs leading-4">No tools match.</li> : null}
                  </ul>
                  {matchingTools.length > shownTools.length ? (
                    <div className="py-1.5">
                      <Button variant="ghost" size="compact" className="text-fg3 -ml-2" onClick={() => setToolLimit((limit) => limit + TOOL_PAGE)}>
                        {`Show ${Math.min(TOOL_PAGE, matchingTools.length - shownTools.length)} more`}
                      </Button>
                    </div>
                  ) : null}
                </div>
              </>
            )}
          </Section>
        ) : null}

        {metadata}
      </SideDrawerBody>
    </>
  );
}

