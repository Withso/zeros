// The Add drawer (Cust-MCP-Add): a paste box for a URL, command or
// configuration and a Custom server row, each opening the server's form as a
// second step with Back; Import from other tools on This computer only (D28).
// An address another view already has asks first (D37). An admin's Share in
// the organization view opens "Share a server with <Org>" instead
// (Cust-MCP-Edit-flows #2).

import { useId, useState, type ReactNode } from "react";
import { ChevronDown, Download, Globe, Plus, Search } from "lucide-react";

import { Input } from "../../../shared/ui";

import { InputGroup, InputGroupAddon, InputGroupInput } from "../../../shared/ui/primitives/input-group";
import { Button } from "../../../shared/ui/primitives/button";
import { MessageRow } from "../../../shared/ui/primitives/message-row";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../../shared/ui/primitives/select";
import { SideDrawerBody, SideDrawerFooter, SideDrawerHeader } from "../../../shared/ui/primitives/side-drawer";
import { SettingsField, SettingsLinkRow, SettingsList, SettingsRow } from "../../settings/settings-ui";
import { Checkbox } from "../../../shared/ui/primitives/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "../../../shared/ui/primitives/popover";
import { SegmentedControl } from "../../../shared/ui/primitives/segmented-control";
import { SkeletonLine } from "../../../shared/ui/primitives/skeleton";
import { parseMcpConfiguration, serverNameFromUrl } from "../mcp-configuration-import";
import { MCP_MAC_ONLY_COMMAND_HINT, mcpMacOnlyCommand } from "../../../../../shared/mcp-mac-only-command";
import { mcpDraftError } from "../mcp-form-save";
import { secureDraftFromServer, serverFromDraft, type Draft, type RawServer } from "../mcp-server-model";
import { connectionDraftFrom, McpConnectionForm, usableConnectionDraft, type AuthOption } from "./mcp-connection-form";
import { catalogForHost, mcpDisplayName, mcpLogoIdentity, stdioPackage, type McpCatalogEntry } from "./mcp-logo-catalog";
import { usedInChoices, usedInSummary } from "./mcp-drawer-model";
import { McpImportStep } from "./mcp-import-step";
import { McpLogo } from "./mcp-logo";
import type { McpAddressEntry } from "./customize-view-model";
import { sharedToolRules, type McpToolCeiling, type McpToolRules } from "./mcp-drawer-model";

/** A new remote server signs in by default (Cust-MCP-Add-flows #2). */
function newDraft(): Draft {
  return { ...secureDraftFromServer(null), transport: "http", auth: "oauth" };
}

type AddOwner = "organization" | "user";

const TOOL_CEILINGS = [
  { value: "off", label: "Off" },
  { value: "ask", label: "Ask" },
  { value: "allow", label: "Allow" },
] as const;

/** A shared server's sign-in, in members' terms (Cust-MCP-Edit-flows #2). */
const SHARE_AUTH: readonly AuthOption[] = [
  { value: "oauth", label: "Each member signs in" },
  { value: "header", label: "Shared API key" },
];

const SHARED_NAME_MAX = 128;
const RESERVED_SERVER_NAME = "zeros-gateway";

/** The Share form has no Name (Cust-MCP-Edit-flows #2): a shared server is
 * named for its product, its address or its package, with a number when the
 * organization already has that name. */
export function sharedServerName(draft: Pick<Draft, "transport" | "url" | "command" | "args">, taken: ReadonlySet<string>): string {
  let base = "server";
  if (draft.transport === "stdio") {
    const server = { name: "", transport: "stdio", command: draft.command, args: draft.args ?? [] };
    const packaged = stdioPackage(server);
    base = mcpLogoIdentity(server).catalog?.id ?? packaged?.split("/").pop() ?? (draft.command.trim().split(/[\\/]/).pop() || "server");
  } else {
    try { base = serverNameFromUrl(draft.url.trim()); } catch { /* the URL's own error shows */ }
  }
  // A name the save accepts (draftError): no control characters, at most
  // 128 characters with its number, and never the gateway's reserved name.
  base = [...base].filter((char) => char.charCodeAt(0) > 31 && char.charCodeAt(0) !== 127).join("").trim() || "server";
  // Each cut is trimmed as the save trims it, before it's checked.
  const named = (suffix: string) => `${base.slice(0, SHARED_NAME_MAX - suffix.length).trimEnd()}${suffix}`;
  const unavailable = (name: string) => taken.has(name) || name === RESERVED_SERVER_NAME;
  if (!unavailable(named(""))) return named("");
  let number = 2;
  while (unavailable(named(`-${number}`))) number += 1;
  return named(`-${number}`);
}

/** A row's 28px icon tile, as the server rows draw their logos. */
function RowIcon({ children }: { children: ReactNode }) {
  return <span aria-hidden="true" className="bg-selected-bg text-fg2 flex size-7 shrink-0 items-center justify-center rounded-md [&_svg]:size-3.5">{children}</span>;
}

/** D37's words for the same address in another view, asked in the drawer (Q6 A). */
export function duplicateWarning(entry: McpAddressEntry): string {
  if (entry.view === "org") return `${entry.viewLabel} already shares this server. Add your own copy anyway?`;
  const name = mcpDisplayName(entry.server) || String(entry.server.name);
  return `${name} is already ${entry.view === "local" ? "on" : "in"} ${entry.viewLabel}. Add your own copy anyway?`;
}

export function McpAddDrawerContent({ targetLabel, targetHint, takenNames, canImport, initialStep, thisComputerOption, thisComputerFixed = false, thisComputerNote, inCloud = false, secretsStayHere = false, findDuplicate, onAdd, onCancel, owner, owners, onOwnerChange, repository, shareWith, repositories }: {
  /** The view the server is added to. */
  targetLabel: string;
  /** Who gets it there, after "Adds to <view>:". */
  targetHint?: string;
  /** A repository view: who the server is for. Without `onOwnerChange` the
   * choice is fixed, as for members (Cust-MCP-Edit-flows #5). */
  owner?: AddOwner;
  owners?: readonly { value: AddOwner; label: string }[];
  onOwnerChange?: (owner: AddOwner) => void;
  /** A repository view: the repository it adds to, shown read-only. */
  repository?: string;
  /** The organization view, for an admin: opens "Share a server with <Org>". */
  shareWith?: string;
  /** The organization's repositories, for the Share form's Used in; `data` is undefined until read. */
  repositories?: { data: readonly { value: string; label: string }[] | undefined; error: string | null };
  takenNames: ReadonlySet<string>;
  canImport: boolean;
  /** Opens on Import from other tools (the first-run offer). */
  initialStep?: "import";
  findDuplicate: (server: RawServer) => McpAddressEntry | null;
  /** Myself: "Install for: This computer only" (Cust-MCP-Add-flows #2). */
  thisComputerOption?: boolean;
  /** The This computer view: "Install for" shows This computer only, ticked
   * and fixed, since it adds here (Cust-MCP-States #3). */
  thisComputerFixed?: boolean;
  /** The note when This computer only is ticked, if not the This computer view's. */
  thisComputerNote?: string;
  /** It adds to Myself or the organization, where cloud chats get it, unless
   * This computer only is ticked: a command on this Mac stays here (D19, D77). */
  inCloud?: boolean;
  /** It adds to this computer (This computer, a checkout), so its keys stay
   * in this computer's vault (Cust-MCP-States #3). */
  secretsStayHere?: boolean;
  /** Resolves true once the server is saved; `thisComputer` when it goes to
   * This computer instead; `required` when a shared server is on for every
   * member (members can't turn it off); `toolRules` the most a shared
   * server's tools may do; `excluded` the repositories a shared server is
   * not used in. */
  /** `logo`: one picked in the form (Cust-MCP-Add-flows #2), saved with the new server. */
  onAdd: (draft: Draft, where: { thisComputer: boolean; required?: boolean; toolRules?: McpToolRules; excluded?: string[]; logo?: string }) => Promise<boolean>;
  onCancel: () => void;
}) {
  const id = useId();
  const [paste, setPaste] = useState("");
  const [candidates, setCandidates] = useState<RawServer[]>([]);
  const [candidate, setCandidate] = useState("0");
  const [connection, setConnection] = useState(() => connectionDraftFrom(newDraft()));
  const [error, setError] = useState<string | null>(null);
  const [duplicate, setDuplicate] = useState<McpAddressEntry | null>(null);
  const [saving, setSaving] = useState(false);
  const [thisComputer, setThisComputer] = useState(false);
  const [membersCanTurnOff, setMembersCanTurnOff] = useState(true);
  const [ceiling, setCeiling] = useState<McpToolCeiling>("ask");
  // The Share form's Used in: every repository until some are unticked.
  const [excluded, setExcluded] = useState<string[]>([]);
  // A pasted address waits on the first step: a known product first, then
  // "Add as a custom server" (Cust-MCP-Add-flows #1).
  const [found, setFound] = useState<{ server: RawServer; entry: McpCatalogEntry | null } | null>(null);

  // Two steps (Cust-MCP-Add, Cust-MCP-Add-flows): the paste box and Custom
  // server, then the server's form, with Back.
  const [step, setStep] = useState<"pick" | "custom" | "import" | "share">(() => (shareWith ? "share" : initialStep === "import" && canImport ? "import" : "pick"));
  const fill = (server: RawServer) => {
    setConnection(connectionDraftFrom(secureDraftFromServer(server)));
    setDuplicate(null);
    setError(null);
  };
  const parse = (text: string) => {
    if (!text.trim()) return;
    const result = parseMcpConfiguration(text);
    if (result.error || !result.servers.length) { setError(result.error ?? "Nothing to add in that text."); return; }
    if (/^https?:\/\//i.test(text.trim()) && result.servers.length === 1) {
      const server = result.servers[0]!;
      const entry = catalogForHost(new URL(String(server.url)).hostname);
      setFound({ server: { ...server, auth: "oauth" }, entry });
      setPaste(text.trim());
      return;
    }
    setFound(null);
    setCandidates(result.servers);
    setCandidate("0");
    fill(result.servers[0]!);
    setPaste("");
    setStep("custom");
  };

  // A command or folder on this Mac can't go to the cloud: This computer
  // only is ticked and locked with the reason, where it is offered (D19).
  const macOnly = inCloud && step === "custom" && connection.draft.transport === "stdio"
    ? mcpMacOnlyCommand({ transport: "stdio", command: connection.draft.command, cwd: connection.draft.cwd }) : null;
  const keptHere = !!thisComputerOption && (thisComputer || !!macOnly);
  // The This computer view says why a command can only run here, where it can tell.
  const hereOnly = thisComputerFixed && step === "custom" && connection.draft.transport === "stdio"
    ? mcpMacOnlyCommand({ transport: "stdio", command: connection.draft.command, cwd: connection.draft.cwd }) : null;

  const submit = async (force: boolean) => {
    const typed = usableConnectionDraft(connection);
    const draft = step === "share" ? { ...typed, name: sharedServerName(typed, takenNames) } : typed;
    const problem = mcpDraftError(draft, new Set(takenNames), { cloud: inCloud && !keptHere });
    if (problem) { setError(problem); return; }
    setError(null);
    if (!force) {
      const found = findDuplicate(serverFromDraft(draft, null));
      if (found) { setDuplicate(found); return; }
    }
    setDuplicate(null);
    setSaving(true);
    // Saved: the drawer stays busy until it turns into the new server's.
    let saved = false;
    // A shared command's tools aren't checked, so it has no "Most it may do".
    const logo = step !== "share" && connection.logo ? { logo: connection.logo } : {};
    const where = step !== "share" ? { thisComputer: keptHere, ...logo }
      : { thisComputer: false, required: !membersCanTurnOff, excluded, ...(draft.transport !== "stdio" ? { toolRules: sharedToolRules(ceiling) } : {}) };
    try { saved = await onAdd(draft, where); }
    finally { if (!saved) setSaving(false); }
  };

  // The pick step says where it adds, unless a paste is found or the
  // Repository field says it (Cust-MCP-Add-flows #1, Edit-flows #5).
  const note = found || repository ? null : `Adds to ${targetLabel}${targetHint ? `: ${targetHint}` : "."}`;
  const organizationOwner = owners?.find((option) => option.value === "organization")?.label;

  if (step === "import") return <McpImportStep onBack={() => setStep("pick")} onDone={onCancel} />;

  if (step === "pick") {
    return (
      <>
        <SideDrawerHeader title="Add MCP server" />
        <SideDrawerBody>
          <InputGroup>
            <InputGroupAddon><Search aria-hidden="true" /></InputGroupAddon>
            <InputGroupInput
              id={`${id}-paste`}
              aria-label="Paste a URL or a config"
              value={paste}
              placeholder="Paste a URL or a config"
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => { setPaste(event.target.value); setError(null); setFound(null); }}
              onPaste={(event) => {
                const text = event.clipboardData.getData("text");
                if (!text) return;
                event.preventDefault();
                parse(text);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); parse(paste); }
              }}
            />
          </InputGroup>
          {error ? <MessageRow tone="error" role="alert" flush>{error}</MessageRow> : null}
          {found ? (
            <>
              {/* One card: the known product, then the address as a custom
                  server (Cust-MCP-Add-flows #1). */}
              <section aria-label={found.entry ? "Found" : "Pasted address"} className="flex flex-col gap-2">
                {found.entry ? <h3 className="text-fg1 m-0 px-0.5 text-xs leading-4.5 font-medium">Found</h3> : null}
                <SettingsList>
                  {found.entry ? (
                    <SettingsRow label={found.entry.name} hint={`${new URL(String(found.server.url)).hostname} · known server`}
                      leading={<McpLogo server={found.server} size="tile" />}>
                      <Button variant="secondary" size="compact" onClick={() => { fill({ ...found.server, name: found.entry!.id }); setCandidates([]); setStep("custom"); }}>Add</Button>
                    </SettingsRow>
                  ) : null}
                  <SettingsLinkRow label="Add as a custom server" hint={<span className="font-mono">{String(found.server.url)}</span>}
                    leading={<RowIcon><Globe /></RowIcon>}
                    onClick={() => { fill(found.server); setCandidates([]); setStep("custom"); }} />
                </SettingsList>
              </section>
              <p className="text-fg3 m-0 px-0.5 text-3xxs leading-4">Pasting JSON or TOML from another tool lists every server it holds, ready to import.</p>
            </>
          ) : null}
          {owner && owners ? (
            <SettingsField label="Owner" className="py-0" hint={!onOwnerChange && organizationOwner ? `Admins can pick ${organizationOwner}` : undefined}>
              <Select value={owner} disabled={!onOwnerChange} onValueChange={(next) => onOwnerChange?.(next as AddOwner)}>
                <SelectTrigger aria-label="Owner" className="w-fit min-w-40"><SelectValue /></SelectTrigger>
                <SelectContent>{owners.map((option) => <SelectItem value={option.value} key={option.value}>{option.label}</SelectItem>)}</SelectContent>
              </Select>
            </SettingsField>
          ) : null}
          {repository ? (
            <SettingsField label="Repository" htmlFor={`${id}-repository`} className="py-0" hint="Only chats in this repository get it">
              <Input id={`${id}-repository`} aria-label="Repository" value={repository} readOnly className="text-fg1 font-sans text-xs" />
            </SettingsField>
          ) : null}
          {found ? null : (
            <SettingsList>
              <SettingsLinkRow label="Custom server" hint="A URL or a command" leading={<RowIcon><Plus /></RowIcon>}
                onClick={() => { setConnection(connectionDraftFrom(newDraft())); setDuplicate(null); setError(null); setCandidates([]); setStep("custom"); }} />
              {canImport ? (
                <SettingsLinkRow label="Import from other tools" hint="Cursor, Claude Code and more" leading={<RowIcon><Download /></RowIcon>} onClick={() => { setError(null); setStep("import"); }} />
              ) : null}
            </SettingsList>
          )}
          {note ? <p className="text-fg3 m-0 px-0.5 text-3xxs leading-4">{note}</p> : null}
        </SideDrawerBody>
      </>
    );
  }

  const sharing = step === "share";
  return (
    <>
      {sharing
        ? <SideDrawerHeader title={`Share a server with ${shareWith}`} />
        : <SideDrawerHeader title="Custom server" onBack={() => { setStep("pick"); setError(null); setDuplicate(null); }} />}
      <SideDrawerBody>
        {candidates.length > 1 ? (
          <Select value={candidate} onValueChange={(value) => { setCandidate(value); fill(candidates[Number(value)]!); }}>
            <SelectTrigger aria-label="Server to add"><SelectValue /></SelectTrigger>
            <SelectContent>
              {candidates.map((server, index) => <SelectItem value={String(index)} key={index}>{String(server.name)}</SelectItem>)}
            </SelectContent>
          </Select>
        ) : null}
        <section aria-label={sharing ? "Shared server" : "Custom server"} className="flex flex-col gap-4">
          {/* Install for, or the Share form's own fields, come before
              Advanced; the step has no footnote (Cust-MCP-Add-flows #2). */}
          <McpConnectionForm value={connection} onChange={(next) => { setConnection(next); setDuplicate(null); }} disabled={saving}
            secretsHere={!sharing && (secretsStayHere || (!!thisComputerOption && thisComputer))}
            // Sharing names the server itself and keeps no client identity of its own (Cust-MCP-Edit-flows #2).
            {...(sharing ? { authOptions: SHARE_AUTH, showName: false, clientIdentity: false } : {})}>
            {sharing ? (
              <>
                <SettingsField label="Members">
                  <Checkbox checked={membersCanTurnOff} disabled={saving} onChange={() => setMembersCanTurnOff((value) => !value)}
                    label="Members can turn it off" hint={membersCanTurnOff ? undefined : `On for everyone in ${shareWith}`} />
                </SettingsField>
                {connection.draft.transport !== "stdio" ? (
                  <SettingsField label="Most it may do" hint="Members can be stricter, never looser">
                    <SegmentedControl aria-label="Most it may do" value={ceiling} options={TOOL_CEILINGS} disabled={saving} onValueChange={setCeiling} />
                  </SettingsField>
                ) : null}
                <SettingsField label="Used in">
                  <SharedUsedIn name={shareWith ?? ""} repositories={repositories} excluded={excluded} disabled={saving}
                    onChange={(repository, used) => setExcluded((list) => used ? list.filter((name) => name !== repository) : [...list, repository])} />
                </SettingsField>
              </>
            ) : thisComputerFixed ? (
              // Adding here keeps it on this computer (Cust-MCP-States #3).
              <SettingsField label="Install for">
                <Checkbox checked disabled onChange={() => undefined} label="This computer only" hint={hereOnly ? MCP_MAC_ONLY_COMMAND_HINT[hereOnly] : "Cloud chats and your other computers don’t get it"} />
              </SettingsField>
            ) : thisComputerOption ? (
              <SettingsField label="Install for">
                <Checkbox checked={keptHere} disabled={saving || !!macOnly} onChange={() => setThisComputer((value) => !value)}
                  label="This computer only"
                  hint={macOnly ? MCP_MAC_ONLY_COMMAND_HINT[macOnly] : keptHere ? thisComputerNote ?? "Only on this computer, in every organization." : "Off: Myself, runs here and in your cloud chats"} />
              </SettingsField>
            ) : null}
          </McpConnectionForm>
        </section>
      </SideDrawerBody>
      <SideDrawerFooter className="flex-col items-stretch">
        {error ? <MessageRow tone="error" role="alert" flush>{error}</MessageRow> : null}
        {/* Asked once, in the drawer: the add button adds anyway, Cancel leaves (D37, Q6 A). */}
        {duplicate ? <MessageRow tone="warning" role="alert" flush>{duplicateWarning(duplicate)}</MessageRow> : null}
        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" onClick={onCancel} disabled={saving}>Cancel</Button>
          <Button variant="primary" loading={saving} onClick={() => void submit(!!duplicate)}>
            {sharing ? "Share" : connection.draft.transport !== "stdio" && connection.draft.auth === "oauth" ? "Add and sign in" : "Add server"}
          </Button>
        </div>
      </SideDrawerFooter>
    </>
  );
}

/** The Share form's Used in (Cust-MCP-Edit-flows #2): every repository of the
 * organization, ticked unless the new server is left out of it. */
function SharedUsedIn({ name, repositories, excluded, disabled, onChange }: {
  name: string;
  repositories?: { data: readonly { value: string; label: string }[] | undefined; error: string | null };
  excluded: readonly string[];
  disabled: boolean;
  onChange: (repository: string, used: boolean) => void;
}) {
  const choices = repositories?.data ? usedInChoices(repositories.data, excluded) : [];
  const summary = usedInSummary(excluded);
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="secondary" aria-label={`Used in: ${summary}`} disabled={disabled} className="w-fit min-w-40 justify-between">
          <span className="min-w-0 truncate">{summary}</span>
          <ChevronDown aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" size="md" className="flex max-h-96 flex-col gap-2" data-mcp-share-used-in="">
        <p className="text-fg3 m-0 px-0.5 text-3xxs leading-4">{`Repositories in ${name}`}</p>
        {repositories?.error && !repositories.data ? <MessageRow tone="error" role="alert" flush>{repositories.error}</MessageRow>
          : !repositories?.data ? (
            <div aria-busy="true" className="flex flex-col">
              {["46%", "34%"].map((width) => (
                <div key={width} aria-hidden className="flex h-8 items-center"><SkeletonLine style={{ width }} /></div>
              ))}
            </div>
          ) : (
            <ul aria-label="Used in" className="m-0 flex list-none flex-col overflow-y-auto p-0">
              {choices.map((choice) => (
                <li key={choice.repository} className="flex min-h-8 items-center">
                  <Checkbox checked={choice.used} onChange={() => onChange(choice.repository, !choice.used)} label={choice.label} />
                </li>
              ))}
              {choices.length === 0 ? <li className="text-fg3 text-3xxs leading-4">No repositories yet.</li> : null}
            </ul>
          )}
      </PopoverContent>
    </Popover>
  );
}
