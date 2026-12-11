// The connection fields of one MCP server, for the server drawer and the Add
// drawer: Remote URL or Command (D48: legacy SSE stays only on servers that
// already use it), sign-in method, headers and variables stored through the
// vault, and "Advanced client identity" (D33, today's OAuth client options).

import { useId } from "react";
import { ChevronRight, Plus, Trash2 } from "lucide-react";

import { cn, Input } from "../../../shared/ui";
import { Button } from "../../../shared/ui/primitives/button";
import { IconButton } from "../../../shared/ui/primitives/icon-button";
import { SegmentedControl } from "../../../shared/ui/primitives/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../../shared/ui/primitives/select";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../../../shared/ui/primitives/elements";
import { SettingsField, SettingsRow } from "../../settings/settings-ui";
import { KeyValueFields } from "../mcp-server-editor";
import { nextKvId, type Draft, type OAuthClientMode, type Transport } from "../mcp-server-model";

export interface ArgRow { id: number; value: string }

export interface ConnectionDraft {
  draft: Draft;
  args: ArgRow[];
}

export function connectionDraftFrom(draft: Draft): ConnectionDraft {
  return { draft, args: (draft.args ?? []).map((value) => ({ id: nextKvId(), value })) };
}

/** An HTTP server's variables only fill ${NAME} in its headers. */
export function variablesApply(draft: Draft): boolean {
  return draft.transport === "stdio" || draft.auth === "header" || (draft.auth === "oauth" && draft.headers.length > 0);
}

/** What a save sends: input for a method that is not chosen stays in the
 * form but never leaves it. */
export function usableConnectionDraft({ draft, args }: ConnectionDraft): Draft {
  return {
    ...draft,
    args: args.map((row) => row.value),
    headers: draft.auth === "none" || draft.transport === "stdio" ? [] : draft.headers,
    env: variablesApply(draft) ? draft.env : [],
  };
}

const OAUTH_CLIENTS: { value: OAuthClientMode; label: string }[] = [
  { value: "auto", label: "Automatic" },
  { value: "metadata", label: "Zeros’ published identity" },
  { value: "dynamic", label: "Register automatically" },
  { value: "custom", label: "Your own client" },
];

const KIND_OPTIONS = [
  { value: "remote", label: "Remote URL" },
  { value: "command", label: "Command" },
] as const;

export function McpConnectionForm({ value, onChange, legacyTransport, savedClientSecret = false, disabled = false, showName = true, nameAutoFocus = false }: {
  value: ConnectionDraft;
  onChange: (next: ConnectionDraft) => void;
  /** The saved transport, so an existing legacy SSE server keeps it. */
  legacyTransport?: Transport | null;
  /** An existing server: a blank client secret keeps the saved one, and it
   * can be removed explicitly. */
  savedClientSecret?: boolean;
  disabled?: boolean;
  showName?: boolean;
  nameAutoFocus?: boolean;
}) {
  const id = useId();
  const { draft, args } = value;
  const set = <K extends keyof Draft>(key: K, next: Draft[K]) => onChange({ draft: { ...draft, [key]: next }, args });
  const setArgs = (next: ArgRow[]) => onChange({ draft, args: next });
  const remote = draft.transport !== "stdio";
  const fieldCls = "text-fg1 font-sans text-xs";
  return (
    <fieldset disabled={disabled} className="m-0 flex min-w-0 flex-col border-0 p-0">
      {showName ? (
        <SettingsField label="Name" htmlFor={`${id}-name`}>
          <Input id={`${id}-name`} autoFocus={nameAutoFocus} value={draft.name} onChange={(event) => set("name", event.target.value)}
            placeholder="e.g. context7" className={fieldCls} autoComplete="off" spellCheck={false} />
        </SettingsField>
      ) : null}
      <SettingsRow label="Type" hint={draft.transport === "sse" ? "Legacy SSE" : undefined}>
        <SegmentedControl
          aria-label="Server type"
          value={remote ? "remote" : "command"}
          options={KIND_OPTIONS}
          disabled={disabled}
          onValueChange={(kind) => set("transport", kind === "command" ? "stdio" : legacyTransport === "sse" ? "sse" : "http")}
        />
      </SettingsRow>
      {remote ? (
        <>
          <SettingsField label="URL" htmlFor={`${id}-url`}>
            <Input id={`${id}-url`} value={draft.url} onChange={(event) => set("url", event.target.value)}
              placeholder="https://mcp.example.com/mcp" className={fieldCls} spellCheck={false} autoComplete="off" />
          </SettingsField>
          <SettingsRow label="Sign-in">
            <Select value={draft.auth} onValueChange={(next) => set("auth", next as Draft["auth"])} disabled={disabled}>
              <SelectTrigger aria-label="Authentication" className="min-w-40"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="oauth">Sign in</SelectItem>
                <SelectItem value="header">API key</SelectItem>
                <SelectItem value="none">No sign-in</SelectItem>
              </SelectContent>
            </Select>
          </SettingsRow>
          {draft.auth === "header" || (draft.auth === "oauth" && draft.headers.length > 0) ? (
            <SettingsField label="Headers" hint="Stored securely. Use ${NAME} for a variable.">
              <KeyValueFields kind="header" rows={draft.headers} onChange={(rows) => set("headers", rows)} />
            </SettingsField>
          ) : null}
        </>
      ) : (
        <>
          <SettingsField label="Command" htmlFor={`${id}-command`}>
            <Input id={`${id}-command`} value={draft.command} onChange={(event) => set("command", event.target.value)}
              placeholder="npx" className={fieldCls} spellCheck={false} />
          </SettingsField>
          <SettingsField label="Arguments">
            <div className="flex flex-col gap-2">
              {args.map((row, index) => (
                <div className="flex items-center gap-2" key={row.id}>
                  <Input aria-label={`Argument ${index + 1}`} value={row.value} spellCheck={false} className={cn(fieldCls, "min-w-0")}
                    placeholder={index === 0 ? "--yes" : "Argument"}
                    onChange={(event) => setArgs(args.map((entry) => entry.id === row.id ? { ...entry, value: event.target.value } : entry))} />
                  <IconButton size="standard" label={`Remove argument ${index + 1}`} onClick={() => setArgs(args.filter((entry) => entry.id !== row.id))}>
                    <Trash2 aria-hidden="true" />
                  </IconButton>
                </div>
              ))}
              <Button variant="secondary" className="self-center" onClick={() => setArgs([...args, { id: nextKvId(), value: "" }])}>
                <Plus aria-hidden="true" />Add argument
              </Button>
            </div>
          </SettingsField>
          <SettingsField label="Working directory" htmlFor={`${id}-cwd`} hint="Optional. Relative to the workspace.">
            <Input id={`${id}-cwd`} value={draft.cwd} onChange={(event) => set("cwd", event.target.value)}
              placeholder="Workspace folder" className={fieldCls} spellCheck={false} />
          </SettingsField>
          <SettingsField label="Also listens on" htmlFor={`${id}-listen`} hint="Optional local HTTP endpoint.">
            <Input id={`${id}-listen`} value={draft.listenUrl ?? ""} onChange={(event) => set("listenUrl", event.target.value)}
              placeholder="http://127.0.0.1:8080/mcp" className={fieldCls} spellCheck={false} />
          </SettingsField>
        </>
      )}
      {variablesApply(draft) ? (
        <SettingsField label="Variables" hint={remote ? "Use in headers as ${NAME}." : "Stored securely."}>
          <KeyValueFields kind="variable" rows={draft.env} onChange={(rows) => set("env", rows)} />
        </SettingsField>
      ) : null}
      {remote && draft.auth === "oauth" ? (
        <Collapsible defaultOpen={draft.oauthMode === "custom"}>
          <CollapsibleTrigger asChild>
            <Button variant="ghost" className="text-fg2 group px-0">
              Advanced client identity
              <ChevronRight className="group-data-[state=open]:rotate-90" aria-hidden="true" />
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <SettingsRow label="OAuth client">
              <Select value={draft.oauthMode ?? "auto"} onValueChange={(next) => set("oauthMode", next as OAuthClientMode)} disabled={disabled}>
                <SelectTrigger aria-label="OAuth client" className="min-w-40"><SelectValue /></SelectTrigger>
                <SelectContent>{OAUTH_CLIENTS.map((client) => <SelectItem value={client.value} key={client.value}>{client.label}</SelectItem>)}</SelectContent>
              </Select>
            </SettingsRow>
            {draft.oauthMode === "custom" ? (
              <>
                <SettingsField label="Client ID" htmlFor={`${id}-client`}>
                  <Input id={`${id}-client`} value={draft.oauthClientId} onChange={(event) => set("oauthClientId", event.target.value)}
                    placeholder="Registered client ID" className={fieldCls} spellCheck={false} />
                </SettingsField>
                <SettingsField label="Client secret" htmlFor={`${id}-secret`}>
                  <Input id={`${id}-secret`} type="password" autoComplete="new-password" value={draft.oauthClientSecret}
                    onChange={(event) => onChange({ draft: { ...draft, oauthClientSecret: event.target.value, clearOAuthClientSecret: false }, args })}
                    placeholder={savedClientSecret ? (draft.clearOAuthClientSecret ? "Removed on save" : "Leave blank to keep saved value") : "Optional"} className={fieldCls} />
                </SettingsField>
                {savedClientSecret ? (
                  <Button variant="ghost" className="self-start"
                    onClick={() => onChange({ draft: { ...draft, clearOAuthClientSecret: !draft.clearOAuthClientSecret, oauthClientSecret: "" }, args })}>
                    {draft.clearOAuthClientSecret ? "Keep saved client secret" : "Remove saved client secret"}
                  </Button>
                ) : null}
              </>
            ) : null}
            <SettingsField label="Scopes" htmlFor={`${id}-scopes`} hint="Optional, space-separated.">
              <Input id={`${id}-scopes`} value={draft.oauthScopes} onChange={(event) => set("oauthScopes", event.target.value)}
                placeholder="Service defaults" className={fieldCls} spellCheck={false} />
            </SettingsField>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </fieldset>
  );
}
