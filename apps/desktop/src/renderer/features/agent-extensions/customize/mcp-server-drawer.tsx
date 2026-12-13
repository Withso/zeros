// The server drawer: Use, the one account, Used in for servers in every repository,
// Tools (Off / Allow where the runtime enforces it, otherwise a list), the
// connection for servers you can edit, Remove, and Metadata last. Changes save
// as you go; only the connection fields wait for Save.

import { useEffect, useId, useMemo, useState, type ReactNode } from "react";

import { cn } from "../../../shared/ui/cn";
import { Input } from "../../../shared/ui";
import { Button } from "../../../shared/ui/primitives/button";
import { Switch } from "../../../shared/ui/primitives/switch";
import { Checkbox } from "../../../shared/ui/primitives/checkbox";
import { SegmentedControl } from "../../../shared/ui/primitives/segmented-control";
import { MessageRow } from "../../../shared/ui/primitives/message-row";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../../shared/ui/primitives/select";
import { SkeletonLine } from "../../../shared/ui/primitives/skeleton";
import { SideDrawerBody, SideDrawerHeader } from "../../../shared/ui/primitives/side-drawer";
import { mcpDraftError, type McpSecretChanges } from "../mcp-form-save";
import { asString, disabledToolsOf, isEnabled, secureDraftFromServer, transportOf, type Draft } from "../mcp-server-model";
import { connectionDraftFrom, McpConnectionForm, usableConnectionDraft, type ConnectionDraft } from "./mcp-connection-form";
import {
  cloudSecretChanges,
  cloudSecretFieldId,
  cloudSecretFields,
  mcpServerMetadata,
  moveConfirmText,
  repositoryAccountChoice,
  toolAccessEnforced,
  usedInChoices,
  usedInSummary,
  type ThisComputerOnly,
} from "./mcp-drawer-model";
import { McpLogo } from "./mcp-logo";
import type { McpRow } from "./mcp-view-sources";

const STATUS_TEXT: Record<McpRow["tone"], string> = {
  neutral: "text-fg1",
  success: "text-fg1",
  warning: "text-yellow-text",
  error: "text-red-text",
};
const TOOL_SEARCH_FROM = 12;
/** Long catalogs show this many tools at a time, as today's editor pages them. */
export const TOOL_PAGE = 50;
const TOOL_OPTIONS = [
  { value: "off", label: "Off" },
  { value: "allow", label: "Allow" },
] as const;

export function statusLine(row: Pick<McpRow, "status" | "toolCount" | "server" | "memberOff" | "notUsedHere">): string {
  if (row.notUsedHere) return "Not used in this repository";
  if (row.memberOff && isEnabled(row.server)) return "Off for you";
  return row.toolCount ? `${row.status.label} · ${row.toolCount} ${row.toolCount === 1 ? "tool" : "tools"}` : row.status.label;
}

/** A comparable form of what a save sends, without row ids. */
function draftSignature(value: ConnectionDraft): string {
  const draft = usableConnectionDraft(value);
  const rows = (list: Draft["env"]) => list.filter((row) => row.key.trim() || row.value).map(({ id: _id, ...row }) => row);
  return JSON.stringify({ ...draft, argsText: undefined, env: rows(draft.env), headers: rows(draft.headers) });
}

function Section({ title, children, className }: { title: string; children: ReactNode; className?: string }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className={cn("flex flex-col gap-2", className)}>
      <h3 id={id} className="text-fg1 m-0 text-xs leading-4.5 font-medium">{title}</h3>
      {children}
    </section>
  );
}

export interface McpServerDrawerActions {
  onToggle: (enabled: boolean) => void;
  onToolChange: (tool: string, allow: boolean) => void;
  onSaveConnection: (draft: Draft) => Promise<boolean>;
  onRemove: () => void;
  onSignIn: () => void;
  onSignInWithoutBrowser?: () => void;
  onCancelSignIn: () => void;
  onRetry?: () => void;
  /** Check the saved connection now and list its tools (This computer
   * servers that don't report through the gateway). */
  onCheck?: () => void;
  onSignOut?: () => void;
  onAddToMine?: () => void;
  /** Move between This computer and Myself, after the inline confirm. A
   * Myself server's stored secrets come typed again (D76). */
  onMove?: (toThisComputer: boolean, secrets?: McpSecretChanges) => Promise<boolean>;
  /** An organization server: the person's own Use switch (D5). */
  onUse?: (use: boolean) => void;
  /** An organization server's admins: whether members can turn it off (D81). */
  onRequired?: (required: boolean) => void;
  /** A server for every repository: include or exclude one (D45, D85). */
  onUsedIn?: (repository: string, used: boolean) => void;
  /** A repository view: the account this repository signs in with. */
  onRepositoryAccount?: (accountId: string) => void;
}

/** The organization's repositories for Used in; `data` is undefined until read. */
export interface McpDrawerRepositories {
  data: readonly { value: string; label: string }[] | undefined;
  error: string | null;
}

export function McpServerDrawerContent({ row, organizationName, locked, busy, signingIn, signInWaiting, checking = false, tools, placement = null, repository = null, repositories, actions }: {
  row: McpRow;
  organizationName: string | null;
  /** Why this server can't be changed now, such as being offline. */
  locked?: string | null;
  /** A write for this page is in flight. */
  busy: boolean;
  signingIn: boolean;
  /** Another server's sign-in is in progress (one at a time). */
  signInWaiting: boolean;
  /** A connection check for this server is running. */
  checking?: boolean;
  tools?: readonly string[];
  /** The "This computer only" choice, where it applies (D18). */
  placement?: ThisComputerOnly | null;
  /** The repository view the drawer opened from, if any. */
  repository?: string | null;
  repositories?: McpDrawerRepositories;
  actions: McpServerDrawerActions;
}) {
  const name = asString(row.server.name) || "(unnamed)";
  const editable = row.canEdit && !locked;
  const oauth = transportOf(row.server) !== "stdio" && row.server.auth === "oauth";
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
  const [toolQuery, setToolQuery] = useState("");
  const disabled = new Set(disabledToolsOf(row.server));
  const toolControls = toolAccessEnforced(row);
  const toolList = tools ?? [];
  const [toolLimit, setToolLimit] = useState(TOOL_PAGE);
  const matchingTools = toolQuery.trim() ? toolList.filter((tool) => tool.toLowerCase().includes(toolQuery.trim().toLowerCase())) : toolList;
  const shownTools = matchingTools.slice(0, toolLimit);
  // An organization server: each member's own Use (D5). Used in (D45) for
  // shared servers and your own (D85), which only those who can edit it
  // change. Control planes before these choices send neither.
  const shared = row.storage === "cloud" && row.owner === "organization";
  const memberUse = shared && row.cloud?.use !== undefined && !!actions.onUse;
  // D81: admins require it, so no one turns it off for themselves. Control
  // planes before this choice send no `required`.
  const required = shared && row.cloud?.required === true;
  const usedIn = row.storage === "cloud" && !row.repository && row.cloud?.usedIn !== undefined ? row.cloud.usedIn.excluded : null;
  const usedInEditable = editable && !!actions.onUsedIn;
  const [repoQuery, setRepoQuery] = useState("");
  const [repoLimit, setRepoLimit] = useState(TOOL_PAGE);
  const repoChoices = useMemo(() => usedIn && repositories?.data ? usedInChoices(repositories.data, usedIn) : [], [usedIn, repositories?.data]);
  const matchingRepos = repoQuery.trim() ? repoChoices.filter((choice) => choice.label.toLowerCase().includes(repoQuery.trim().toLowerCase())) : repoChoices;
  const account = oauth && repository && row.storage === "cloud" ? repositoryAccountChoice(row.cloud, repository) : null;
  // The move waits for an inline confirm; null when none is open.
  const [confirmMove, setConfirmMove] = useState<boolean | null>(null);
  const [moving, setMoving] = useState(false);
  // Moving here, a Myself server's stored secrets are typed again (D76).
  const secretFields = useMemo(() => confirmMove === true ? cloudSecretFields(row) : [], [confirmMove, row]);
  const [secretValues, setSecretValues] = useState<Record<string, string>>({});
  const typedSecrets = secretFields.length ? cloudSecretChanges(secretFields, secretValues) : undefined;
  const confirm = confirmMove === null ? null : moveConfirmText(row.server, confirmMove, secretFields.length > 0);
  const closeConfirm = () => { setConfirmMove(null); setSecretValues({}); };
  const move = async (toThisComputer: boolean) => {
    if (!actions.onMove || typedSecrets === null) return;
    setMoving(true);
    try { await actions.onMove(toThisComputer, typedSecrets); }
    finally { setMoving(false); closeConfirm(); }
  };

  const save = async () => {
    const draft = usableConnectionDraft(connection);
    const error = mcpDraftError(draft);
    if (error) { setFormError(error); return; }
    setFormError(null);
    setSaving(true);
    try { await actions.onSaveConnection(draft); }
    finally { setSaving(false); }
  };

  const accountAction = signingIn ? (
    <Button variant="secondary" size="compact" onClick={actions.onCancelSignIn}>Cancel</Button>
  ) : row.status.label === "Connected" ? (
    actions.onSignOut ? <Button variant="secondary" size="compact" disabled={signInWaiting || busy} onClick={actions.onSignOut}>Sign out</Button> : null
  ) : (
    <Button variant="secondary" size="compact" disabled={signInWaiting || busy || !enabled} onClick={actions.onSignIn}>
      {row.status.tone === "error" ? "Reconnect" : "Sign in"}
    </Button>
  );

  return (
    <>
      <SideDrawerHeader title={(
        <span className="flex min-w-0 items-center gap-2">
          <McpLogo server={row.server} size="header" />
          <span className="min-w-0 truncate">{name}</span>
        </span>
      )} />
      <SideDrawerBody>
        <section aria-label="Status" className="flex flex-col gap-1">
          <p className={cn("m-0 text-xs leading-4.5 font-medium", STATUS_TEXT[row.tone])} role="status">
            {signingIn ? "Waiting for the browser…" : statusLine(row)}
          </p>
          <p className="text-fg3 m-0 text-3xxs leading-4 break-words">{row.detail ?? row.status.hint}</p>
          {actions.onCheck ? (
            <Button variant="secondary" size="compact" className="self-start" loading={checking} disabled={busy || !enabled} onClick={actions.onCheck}>
              {row.status.tone === "error" ? "Check again" : "Check connection"}
            </Button>
          ) : row.status.tone === "error" && actions.onRetry && !oauth ? (
            <Button variant="secondary" size="compact" className="self-start" disabled={busy} onClick={actions.onRetry}>Retry</Button>
          ) : null}
        </section>

        {locked && row.storage === "cloud" ? <MessageRow tone="neutral" flush>{locked}</MessageRow> : null}

        {row.storage === "found" || row.storage === "inherited" ? (
          <Section title="Read-only">
            <div className="flex items-center justify-between gap-4">
              <p className="text-fg2 m-0 text-xs leading-4.5">{row.source}</p>
              {actions.onAddToMine ? <Button variant="secondary" size="compact" disabled={busy} onClick={actions.onAddToMine}>Add to mine</Button> : null}
            </div>
          </Section>
        ) : memberUse ? (
          <Section title="Use">
            <div className="flex items-center justify-between gap-4">
              <label htmlFor={`use-${row.key}`} className="text-fg2 text-xs leading-4.5">
                {row.memberOff ? "Off for you" : "On for your agents"}
              </label>
              <Switch id={`use-${row.key}`} aria-label={`Use ${name}`} checked={!row.memberOff} disabled={!!locked || busy || signingIn || !enabled || required}
                onCheckedChange={actions.onUse} />
            </div>
            {row.canEdit ? (
              <>
                <div className="flex items-center justify-between gap-4">
                  <label htmlFor={`share-${row.key}`} className="text-fg2 text-xs leading-4.5">
                    {enabled ? `On for everyone in ${organizationName ?? "your organization"}` : "Off for everyone"}
                  </label>
                  <Switch id={`share-${row.key}`} aria-label={`Share ${name} with everyone`} checked={enabled} disabled={!editable || busy || signingIn}
                    onCheckedChange={actions.onToggle} />
                </div>
                {row.cloud?.required !== undefined && actions.onRequired ? (
                  <div className="flex items-center justify-between gap-4">
                    <label htmlFor={`members-off-${row.key}`} className="text-fg2 text-xs leading-4.5">Members can turn it off</label>
                    <Switch id={`members-off-${row.key}`} aria-label={`Members can turn ${name} off`} checked={!required} disabled={!editable || busy || signingIn}
                      onCheckedChange={(membersCanTurnOff) => actions.onRequired?.(!membersCanTurnOff)} />
                  </div>
                ) : null}
              </>
            ) : !enabled ? <p className="text-fg3 m-0 text-3xxs leading-4">An admin turned it off for everyone.</p>
              : required ? <p className="text-fg3 m-0 text-3xxs leading-4">Required by {organizationName ?? "your organization"} admins</p> : null}
          </Section>
        ) : (
          <Section title="Use">
            <div className="flex items-center justify-between gap-4">
              <label htmlFor={`use-${row.key}`} className="text-fg2 text-xs leading-4.5">
                {enabled ? "On for your agents" : "Off"}
              </label>
              <Switch id={`use-${row.key}`} aria-label={`Use ${name}`} checked={enabled} disabled={!editable || busy || signingIn}
                onCheckedChange={actions.onToggle} />
            </div>
          </Section>
        )}

        {placement && actions.onMove ? (
          <Section title="Storage">
            <Checkbox
              checked={confirmMove ?? placement.checked}
              disabled={!!placement.lock || moving || busy || signingIn}
              onChange={() => { if (confirmMove === null) setConfirmMove(!placement.checked); else closeConfirm(); }}
              label="This computer only"
            />
            {/* Outside the box's label, which dims when disabled. */}
            {placement.lock ? <p className="text-fg3 m-0 text-3xxs leading-4">{placement.lock}</p> : null}
            {confirm ? (
              <div role="group" aria-label={confirm.title} className="flex flex-col gap-2">
                <p className="text-fg1 m-0 text-xs leading-4.5 font-medium">{confirm.title}</p>
                <p className="text-fg2 m-0 text-3xxs leading-4">{confirm.body}</p>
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
                  <Button variant="primary" size="compact" loading={moving} disabled={busy || signingIn || !!placement.lock || typedSecrets === null}
                    onClick={() => void move(confirmMove!)}>Move</Button>
                </div>
              </div>
            ) : null}
          </Section>
        ) : null}

        {oauth && row.storage !== "found" && row.storage !== "inherited" ? (
          <Section title="Account">
            <div className="flex items-center justify-between gap-4">
              <p className="text-fg2 m-0 min-w-0 text-xs leading-4.5">
                {signingIn ? "Finish signing in in your browser." : row.status.label === "Connected" ? "Signed in" : signInWaiting ? "Waiting for another sign-in" : "Not signed in"}
              </p>
              <div className="flex shrink-0 items-center gap-2">
                {!signingIn && actions.onSignInWithoutBrowser && row.status.action === "connect" ? (
                  <Button variant="ghost" size="compact" disabled={signInWaiting || busy || !enabled} onClick={actions.onSignInWithoutBrowser}>Without a browser</Button>
                ) : null}
                {accountAction}
              </div>
            </div>
            {account && repository ? (
              <div className="flex items-center justify-between gap-4">
                <label htmlFor={`account-${row.key}`} className="text-fg2 min-w-0 truncate text-xs leading-4.5">{`In ${repository}`}</label>
                <Select value={account.selected} disabled={!!locked || busy || signingIn || !actions.onRepositoryAccount}
                  onValueChange={(value) => { if (value !== account.selected) actions.onRepositoryAccount?.(value); }}>
                  <SelectTrigger id={`account-${row.key}`} size="compact" aria-label={`Account in ${repository}`}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {account.accounts.map((option) => <SelectItem key={option.id} value={option.id}>{option.label}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
            ) : null}
          </Section>
        ) : null}

        {usedIn ? (
          <Section title="Used in">
            <p className="text-fg3 m-0 text-3xxs leading-4">{usedInSummary(usedIn)}</p>
            {repositories?.error && !repositories.data ? <MessageRow tone="error" role="alert" flush>{repositories.error}</MessageRow>
              : !repositories?.data ? (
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
                </>
              )}
          </Section>
        ) : null}

        {toolList.length > 0 && row.storage !== "found" && row.storage !== "inherited" ? (
          <Section title="Tools">
            {!toolControls ? <p className="text-fg3 m-0 text-3xxs leading-4">Tool limits aren’t supported here yet.</p> : null}
            {toolList.length >= TOOL_SEARCH_FROM ? (
              <Input aria-label="Search tools" placeholder="Search tools" value={toolQuery} onChange={(event) => { setToolQuery(event.target.value); setToolLimit(TOOL_PAGE); }}
                className="text-fg1 font-sans text-xs" spellCheck={false} />
            ) : null}
            <ul className="m-0 flex list-none flex-col p-0">
              {shownTools.map((tool) => (
                <li key={tool} className="flex min-h-8 items-center justify-between gap-4">
                  <span className="text-fg2 min-w-0 truncate font-mono text-3xxs leading-4">{tool}</span>
                  {toolControls ? (
                    <SegmentedControl
                      aria-label={tool}
                      value={disabled.has(tool) ? "off" : "allow"}
                      options={TOOL_OPTIONS}
                      disabled={!editable || busy}
                      onValueChange={(value) => actions.onToolChange(tool, value === "allow")}
                    />
                  ) : null}
                </li>
              ))}
              {shownTools.length === 0 ? <li className="text-fg3 text-3xxs leading-4">No tools match.</li> : null}
            </ul>
            {matchingTools.length > shownTools.length ? (
              <Button variant="ghost" size="compact" className="self-start" onClick={() => setToolLimit((limit) => limit + TOOL_PAGE)}>
                {`Show ${Math.min(TOOL_PAGE, matchingTools.length - shownTools.length)} more`}
              </Button>
            ) : null}
          </Section>
        ) : null}

        {editable ? (
          <Section title="Connection">
            <McpConnectionForm value={connection} onChange={setConnection} legacyTransport={transportOf(row.server)} savedClientSecret
              disabled={saving || busy} />
            {formError ? <MessageRow tone="error" role="alert" flush>{formError}</MessageRow> : null}
            {dirty ? (
              <div className="flex items-center justify-end gap-2">
                <Button variant="ghost" disabled={saving} onClick={() => { setConnection(initial); setFormError(null); }}>Discard</Button>
                <Button variant="primary" loading={saving} onClick={() => void save()}>Save changes</Button>
              </div>
            ) : null}
          </Section>
        ) : null}

        {editable ? (
          <Section title="Remove">
            <div className="flex items-center justify-between gap-4">
              <p className="text-fg3 m-0 text-3xxs leading-4">Agents stop using it in new chats.</p>
              <Button variant="destructive-secondary" size="compact" disabled={busy || signingIn} onClick={actions.onRemove}>Remove</Button>
            </div>
          </Section>
        ) : null}

        <Section title="Metadata">
          <dl className="m-0 flex flex-col gap-2">
            {mcpServerMetadata(row.server, row.source, row, organizationName).map((fact) => (
              <div key={fact.label} className="flex min-w-0 gap-4">
                <dt className="text-fg3 w-24 shrink-0 text-3xxs leading-4">{fact.label}</dt>
                <dd className={cn("text-fg2 m-0 min-w-0 text-3xxs leading-4 break-all", fact.mono && "font-mono")}>{fact.value}</dd>
              </div>
            ))}
          </dl>
        </Section>
      </SideDrawerBody>
    </>
  );
}

