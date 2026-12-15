// The connection fields of one MCP server, for the server drawer and the Add
// drawer: Remote URL or Command (D48: legacy SSE stays only on servers that
// already use it), sign-in method, headers and variables stored through the
// vault, and "Advanced client identity" (D33, today's OAuth client options).

import { useId } from "react";
import { ChevronRight } from "lucide-react";

import { cn, Input } from "../../../shared/ui";
import { Button } from "../../../shared/ui/primitives/button";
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
  /** The Command field as typed, while it is being edited. */
  line?: string;
}

/** Splits a pasted command into words as a shell would (quotes and
 * backslashes), without expanding anything (Cust-MCP-States #3). */
export function splitCommandLine(line: string): string[] {
  const words: string[] = [];
  let word = "", quote: "'" | "\"" | null = null, started = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index]!;
    if (quote === "'") { if (char === "'") quote = null; else word += char; continue; }
    if (quote === "\"") {
      if (char === "\"") quote = null;
      else if (char === "\\" && index + 1 < line.length && "\"\\$`".includes(line[index + 1]!)) word += line[++index];
      else word += char;
      continue;
    }
    if (char === "'" || char === "\"") { quote = char; started = true; continue; }
    if (char === "\\" && index + 1 < line.length) { word += line[++index]; started = true; continue; }
    if (/\s/.test(char)) { if (started) { words.push(word); word = ""; started = false; } continue; }
    word += char; started = true;
  }
  if (started) words.push(word);
  return words;
}

/** The command and its arguments as one line, quoting words that need it. */
export function joinCommandLine(words: readonly string[]): string {
  return words.map((word) => word === "" ? "''" : /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`).join(" ");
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

const AUTH_OPTIONS = [
  { value: "oauth", label: "Sign in" },
  { value: "header", label: "API key" },
  { value: "none", label: "None" },
] as const;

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
  const set = <K extends keyof Draft>(key: K, next: Draft[K]) => onChange({ ...value, draft: { ...draft, [key]: next } });
  const remote = draft.transport !== "stdio";
  const fieldCls = "text-fg1 font-sans text-xs";
  return (
    <fieldset disabled={disabled} className="m-0 flex min-w-0 flex-col border-0 p-0">
      {/* Label above each control, as the frames stack them (Cust-MCP-Add-flows #2). */}
      <SettingsField label="Type" hint={draft.transport === "sse" ? "Legacy SSE" : undefined} className="items-start">
        <SegmentedControl
          aria-label="Server type"
          value={remote ? "remote" : "command"}
          options={KIND_OPTIONS}
          disabled={disabled}
          onValueChange={(kind) => set("transport", kind === "command" ? "stdio" : legacyTransport === "sse" ? "sse" : "http")}
        />
      </SettingsField>
      {remote ? (
        <>
          <SettingsField label="URL" htmlFor={`${id}-url`}>
            <Input id={`${id}-url`} value={draft.url} onChange={(event) => set("url", event.target.value)}
              placeholder="https://mcp.example.com/mcp" className={cn(fieldCls, "font-mono")} spellCheck={false} autoComplete="off" />
          </SettingsField>
          {showName ? (
            <SettingsField label="Name" htmlFor={`${id}-name`}>
              <Input id={`${id}-name`} autoFocus={nameAutoFocus} value={draft.name} onChange={(event) => set("name", event.target.value)}
                placeholder="e.g. context7" className={fieldCls} autoComplete="off" spellCheck={false} />
            </SettingsField>
          ) : null}
          <SettingsField label="Sign-in" className="items-start">
            <SegmentedControl aria-label="Authentication" value={draft.auth} options={AUTH_OPTIONS} disabled={disabled}
              onValueChange={(next) => set("auth", next as Draft["auth"])} />
          </SettingsField>
          {draft.auth === "header" || (draft.auth === "oauth" && draft.headers.length > 0) ? (
            <SettingsField label="Headers" hint="Stored securely. Use ${NAME} for a variable.">
              <KeyValueFields kind="header" rows={draft.headers} onChange={(rows) => set("headers", rows)} />
            </SettingsField>
          ) : null}
        </>
      ) : (
        <>
          <SettingsField label="Command" htmlFor={`${id}-command`} hint="Paste the whole command; arguments are split for you.">
            <Input id={`${id}-command`} value={value.line ?? joinCommandLine([draft.command, ...args.map((row) => row.value)].filter((word, index) => index > 0 || word !== ""))}
              onChange={(event) => {
                const line = event.target.value;
                const [command = "", ...rest] = splitCommandLine(line);
                onChange({ draft: { ...draft, command }, args: rest.map((word) => ({ id: nextKvId(), value: word })), line });
              }}
              placeholder="npx -y @acme/mcp" className={cn(fieldCls, "font-mono")} spellCheck={false} autoComplete="off" />
          </SettingsField>
          {showName ? (
            <SettingsField label="Name" htmlFor={`${id}-name`}>
              <Input id={`${id}-name`} autoFocus={nameAutoFocus} value={draft.name} onChange={(event) => set("name", event.target.value)}
                placeholder="e.g. context7" className={fieldCls} autoComplete="off" spellCheck={false} />
            </SettingsField>
          ) : null}
        </>
      )}
      {variablesApply(draft) ? (
        <SettingsField label="Variables" hint={remote ? "Use in headers as ${NAME}." : "Stored securely."}>
          <KeyValueFields kind="variable" rows={draft.env} onChange={(rows) => set("env", rows)} />
        </SettingsField>
      ) : null}
      {!remote ? (
        <Collapsible defaultOpen={!!draft.cwd.trim() || !!draft.listenUrl?.trim()}>
          <CollapsibleTrigger asChild>
            <Button variant="ghost" className="text-fg2 group px-0">
              <ChevronRight className="group-data-[state=open]:rotate-90" aria-hidden="true" />
              Advanced
              <span className="text-fg3 font-normal">Working directory, local endpoint</span>
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <SettingsField label="Working directory" htmlFor={`${id}-cwd`} hint="Optional. Relative to the workspace.">
              <Input id={`${id}-cwd`} value={draft.cwd} onChange={(event) => set("cwd", event.target.value)}
                placeholder="Workspace folder" className={fieldCls} spellCheck={false} />
            </SettingsField>
            <SettingsField label="Also listens on" htmlFor={`${id}-listen`} hint="Optional local HTTP endpoint.">
              <Input id={`${id}-listen`} value={draft.listenUrl ?? ""} onChange={(event) => set("listenUrl", event.target.value)}
                placeholder="http://127.0.0.1:8080/mcp" className={fieldCls} spellCheck={false} />
            </SettingsField>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
      {remote && draft.auth === "oauth" ? (
        <Collapsible defaultOpen={draft.oauthMode === "custom"}>
          <CollapsibleTrigger asChild>
            <Button variant="ghost" className="text-fg2 group px-0">
              <ChevronRight className="group-data-[state=open]:rotate-90" aria-hidden="true" />
              Advanced client identity
              <span className="text-fg3 font-normal">Client ID and secret, scopes</span>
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
