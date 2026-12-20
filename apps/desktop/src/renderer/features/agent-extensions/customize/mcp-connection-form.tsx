// The connection fields of one MCP server, for the server drawer and the Add
// drawer: Remote URL or Command (D48: legacy SSE stays only on servers that
// already use it), sign-in method, headers and variables stored through the
// vault, and "Advanced client identity" (D33, today's OAuth client options).

import { useId, useRef, type ReactNode } from "react";
import { ChevronRight, Copy, Trash2 } from "lucide-react";

import { cn, Input } from "../../../shared/ui";
import { copyToClipboardWithFallback } from "../../../shared/lib/clipboard";
import { toast } from "../../../shared/ui/primitives/elements";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../../../shared/ui/primitives/input-group";
import { Button } from "../../../shared/ui/primitives/button";
import { IconButton } from "../../../shared/ui/primitives/icon-button";
import { SegmentedControl } from "../../../shared/ui/primitives/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../../shared/ui/primitives/select";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../../../shared/ui/primitives/elements";
import { SettingsAddRow, SettingsField, SettingsList, SettingsRow } from "../../settings/settings-ui";
import { KeyValueFields } from "../mcp-server-editor";
import { nextKvId, type Draft, type KV, type OAuthClientMode, type RawServer, type Transport } from "../mcp-server-model";
import { McpLogo } from "./mcp-logo";
import { mcpLogoSourceText } from "./mcp-logo-catalog";
import { MCP_LOGO_FILE_ACCEPT, MCP_LOGO_FILE_DEPS, mcpLogoFromFile } from "./mcp-logo-file";

export interface ArgRow { id: number; value: string }

export interface ConnectionDraft {
  draft: Draft;
  args: ArgRow[];
  /** The Command field as typed, while it is being edited. */
  line?: string;
  /** A logo picked for the server (Cust-MCP-Add-flows #2), saved with it; null
   * is Reset to the logo found for it. Undefined keeps the saved one. */
  logo?: string | null;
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

export type AuthOption = { value: Draft["auth"]; label: string };

const AUTH_OPTIONS: readonly AuthOption[] = [
  { value: "oauth", label: "Sign in" },
  { value: "header", label: "API key" },
  { value: "none", label: "None" },
];

const KIND_OPTIONS = [
  { value: "remote", label: "Remote URL" },
  { value: "command", label: "Command" },
] as const;

/** What identifies a draft's product for its logo: its name and address. */
function logoServer(draft: Draft, args: readonly ArgRow[]): RawServer {
  return draft.transport === "stdio"
    ? { name: draft.name, transport: "stdio", command: draft.command, args: args.map((row) => row.value) }
    : { name: draft.name, transport: draft.transport, url: draft.url.trim() };
}

/** Name, with the server's logo inside the field and, for a new server,
 * where the logo comes from under it, then "You can change it."
 * (Cust-MCP-Add-flows #2, States #3). Edit doesn't say where it comes from
 * (Cust-MCP-Edit-flows #1), only offers the change. A logo you picked says
 * so, with Reset to the one found. */
function NameField({ id, value, server, autoFocus, source: sourced, logo, onChange, onLogo }: {
  id: string; value: string; server: RawServer; autoFocus: boolean;
  /** A new server: say where its logo comes from. */
  source: boolean;
  /** The logo shown: one picked or saved, else null for the one found. */
  logo: string | null;
  onChange: (name: string) => void;
  /** Absent: the logo can't be changed here. */
  onLogo?: ((logo: string | null) => void) | undefined;
}) {
  const file = useRef<HTMLInputElement>(null);
  const source = sourced ? mcpLogoSourceText(server) : null;
  const pick = async (picked: File | undefined) => {
    if (!picked || !onLogo) return;
    try { onLogo(await mcpLogoFromFile(picked, MCP_LOGO_FILE_DEPS)); }
    catch (error) { toast.error(error instanceof Error ? error.message : "That image can’t be a logo."); }
  };
  const change = (label: string) => (
    <Button type="button" variant="accent" size="inline" className="h-4 px-0" onClick={() => file.current?.click()}>{label}</Button>
  );
  const hint = !onLogo ? source ?? undefined : logo ? (
    <>Your own logo.{" "}{change("Change it")}{" "}
      <Button type="button" variant="accent" size="inline" className="h-4 px-0" onClick={() => onLogo(null)}>Reset</Button></>
  ) : (
    <>{source ? `${source} ` : ""}{change(source ? "You can change it." : sourced ? "Add a logo" : "Change logo")}</>
  );
  return (
    <SettingsField label="Name" htmlFor={id} hint={hint}>
      <InputGroup>
        <InputGroupAddon><McpLogo server={server} size="header" custom={logo} /></InputGroupAddon>
        <InputGroupInput id={id} autoFocus={autoFocus} value={value} onChange={(event) => onChange(event.target.value)}
          placeholder="e.g. context7" className="text-fg1 font-sans text-xs" autoComplete="off" spellCheck={false} />
      </InputGroup>
      {onLogo ? (
        <Input ref={file} type="file" className="sr-only" tabIndex={-1} accept={MCP_LOGO_FILE_ACCEPT} aria-label="Logo image"
          onChange={(event) => { void pick(event.target.files?.[0]); event.target.value = ""; }} />
      ) : null}
    </SettingsField>
  );
}

/** A command's variables as one card: a row per variable, then "+ Add
 * variable" as the last row (Cust-MCP-States #3). */
function VariableRows({ rows, onChange, disabled }: { rows: KV[]; onChange: (rows: KV[]) => void; disabled: boolean }) {
  const fieldCls = "text-fg1 min-w-0 flex-1 font-sans text-xs";
  return (
    <SettingsList>
      {rows.map((row, index) => (
        <div className="flex items-center gap-2" key={row.id}>
          <Input aria-label={`Variable name ${index + 1}`} placeholder="NAME" value={row.key} spellCheck={false} autoComplete="off" className={cn(fieldCls, "font-mono")}
            onChange={(event) => onChange(rows.map((entry) => entry.id === row.id ? { ...entry, key: event.target.value } : entry))} />
          <Input aria-label={`Variable value ${index + 1}`} type="password" autoComplete="new-password" spellCheck={false}
            placeholder={row.stored ? "Saved value" : "Value"} value={row.value} className={fieldCls}
            onChange={(event) => onChange(rows.map((entry) => entry.id === row.id ? { ...entry, value: event.target.value } : entry))} />
          <IconButton size="standard" label={`Remove variable ${index + 1}`} disabled={disabled} onClick={() => onChange(rows.filter((entry) => entry.id !== row.id))}>
            <Trash2 aria-hidden="true" />
          </IconButton>
        </div>
      ))}
      <SettingsAddRow label="Add variable" disabled={disabled}
        onClick={() => onChange([...rows, { id: nextKvId(), key: "", value: "", secret: true, stored: false }])} />
    </SettingsList>
  );
}

/** The address the server's own OAuth app must allow (D33): the control
 * plane's for Zeros-saved servers, the loopback one for This computer. */
export function McpCallbackUrlField({ url }: { url: string }) {
  const id = useId();
  const copy = async () => {
    if (await copyToClipboardWithFallback(url)) toast.success("Callback URL copied");
    else toast.error("Couldn’t copy the callback URL. Select it and copy it.");
  };
  return (
    <SettingsField label="Callback URL" htmlFor={`${id}-callback`} hint="Paste this into the OAuth app">
      <div className="flex items-center gap-2">
        <Input id={`${id}-callback`} readOnly value={url} onFocus={(event) => event.currentTarget.select()}
          className="text-fg1 min-w-0 flex-1 font-mono text-xs" spellCheck={false} />
        <Button variant="secondary" onClick={() => void copy()}><Copy aria-hidden="true" />Copy</Button>
      </div>
    </SettingsField>
  );
}

export function McpConnectionForm({ value, onChange, legacyTransport, savedClientSecret = false, disabled = false, showName = true, nameAutoFocus = false, authOptions = AUTH_OPTIONS, secretsHere = false, callbackUrl = null, clientIdentity = true, savedLogo = null, logoChangeable = true, children }: {
  value: ConnectionDraft;
  onChange: (next: ConnectionDraft) => void;
  /** An existing server's saved transport: its type stays as saved, with no
   * Type control (Cust-MCP-Edit-flows #1), and legacy SSE keeps SSE. */
  legacyTransport?: Transport | null;
  /** An existing server: a blank client secret keeps the saved one, and it
   * can be removed explicitly. */
  savedClientSecret?: boolean;
  disabled?: boolean;
  showName?: boolean;
  nameAutoFocus?: boolean;
  /** The Sign-in choices and their words (the Share form names them for members). */
  authOptions?: readonly AuthOption[];
  /** Where this server signs in, shown with your own client (D33). */
  callbackUrl?: string | null;
  /** "Advanced client identity" for a sign-in server; the Share form has none (Cust-MCP-Edit-flows #2). */
  clientIdentity?: boolean;
  /** Its keys and values stay in this computer's vault (This computer), not
   * in Zeros (Myself, organizations) (Cust-MCP-States #3). */
  secretsHere?: boolean;
  /** The logo saved for this server, a small PNG data URL; null for none. */
  savedLogo?: string | null;
  /** Whether "You can change it." is offered under the logo line. */
  logoChangeable?: boolean;
  /** Fields of the drawer's own, placed after the connection and before the
   * Advanced disclosures (Cust-MCP-Add-flows #2, States #3). */
  children?: ReactNode;
}) {
  const id = useId();
  const { draft, args } = value;
  const set = <K extends keyof Draft>(key: K, next: Draft[K]) => onChange({ ...value, draft: { ...draft, [key]: next } });
  const remote = draft.transport !== "stdio";
  const existing = legacyTransport !== undefined;
  const fieldCls = "text-fg1 font-sans text-xs";
  const server = logoServer(draft, args);
  const logo = value.logo !== undefined ? value.logo : savedLogo;
  const onLogo = logoChangeable ? (next: string | null) => onChange({ ...value, logo: next }) : undefined;
  const stored = secretsHere ? "Values stay in this computer’s Keychain." : "Stored securely.";
  return (
    <fieldset disabled={disabled} className="m-0 flex min-w-0 flex-col border-0 p-0">
      {/* Label above each control, as the frames stack them (Cust-MCP-Add-flows #2). */}
      {existing ? null : (
        <SettingsField label="Type" className="items-start">
          <SegmentedControl
            aria-label="Server type"
            value={remote ? "remote" : "command"}
            options={KIND_OPTIONS}
            disabled={disabled}
            onValueChange={(kind) => set("transport", kind === "command" ? "stdio" : "http")}
          />
        </SettingsField>
      )}
      {remote ? (
        <>
          <SettingsField label="URL" htmlFor={`${id}-url`} hint={draft.transport === "sse" ? "Legacy SSE" : undefined}>
            <Input id={`${id}-url`} value={draft.url} onChange={(event) => set("url", event.target.value)}
              placeholder="https://mcp.example.com/mcp" className={cn(fieldCls, "font-mono")} spellCheck={false} autoComplete="off" />
          </SettingsField>
          {showName ? <NameField id={`${id}-name`} value={draft.name} server={server} autoFocus={nameAutoFocus} source={!existing} logo={logo} onLogo={onLogo} onChange={(name) => set("name", name)} /> : null}
          <SettingsField label="Sign-in" className="items-start"
            hint={existing ? "Changing the URL or sign-in asks every account to sign in again." : undefined}>
            <SegmentedControl aria-label="Authentication" value={draft.auth} options={authOptions} disabled={disabled}
              onValueChange={(next) => set("auth", next as Draft["auth"])} />
          </SettingsField>
          {draft.auth === "header" || (draft.auth === "oauth" && draft.headers.length > 0) ? (
            <SettingsField label="Headers" hint={`${stored} Use \${NAME} for a variable.`}>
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
                onChange({ ...value, draft: { ...draft, command }, args: rest.map((word) => ({ id: nextKvId(), value: word })), line });
              }}
              placeholder="npx -y @acme/mcp" className={cn(fieldCls, "font-mono")} spellCheck={false} autoComplete="off" />
          </SettingsField>
          {showName ? <NameField id={`${id}-name`} value={draft.name} server={server} autoFocus={nameAutoFocus} source={!existing} logo={logo} onLogo={onLogo} onChange={(name) => set("name", name)} /> : null}
        </>
      )}
      {variablesApply(draft) ? remote ? (
        <SettingsField label="Variables" hint="Use in headers as ${NAME}.">
          <KeyValueFields kind="variable" rows={draft.env} onChange={(rows) => set("env", rows)} />
        </SettingsField>
      ) : (
        <SettingsField label="Environment variables" hint={stored}>
          <VariableRows rows={draft.env} onChange={(rows) => set("env", rows)} disabled={disabled} />
        </SettingsField>
      ) : null}
      {children}
      {!remote ? (
        <Collapsible defaultOpen={!!draft.cwd.trim() || !!draft.listenUrl?.trim()}>
          <CollapsibleTrigger asChild>
            <Button variant="ghost" className="text-fg2 group px-0">
              <ChevronRight className="group-data-[state=open]:rotate-90" aria-hidden="true" />
              Advanced
              {existing ? null : <span className="text-fg3 font-normal">Working directory, also listens on</span>}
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
      {remote && draft.auth === "oauth" && clientIdentity ? (
        <Collapsible defaultOpen={draft.oauthMode === "custom"}>
          <CollapsibleTrigger asChild>
            <Button variant="ghost" className="text-fg2 group px-0">
              <ChevronRight className="group-data-[state=open]:rotate-90" aria-hidden="true" />
              Advanced client identity
              {existing ? null : <span className="text-fg3 font-normal">Client ID and secret, scopes</span>}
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
                    onChange={(event) => onChange({ ...value, draft: { ...draft, oauthClientSecret: event.target.value, clearOAuthClientSecret: false } })}
                    placeholder={savedClientSecret ? (draft.clearOAuthClientSecret ? "Removed on save" : "Leave blank to keep saved value") : "Optional"} className={fieldCls} />
                </SettingsField>
                {savedClientSecret ? (
                  <Button variant="ghost" className="self-start"
                    onClick={() => onChange({ ...value, draft: { ...draft, clearOAuthClientSecret: !draft.clearOAuthClientSecret, oauthClientSecret: "" } })}>
                    {draft.clearOAuthClientSecret ? "Keep saved client secret" : "Remove saved client secret"}
                  </Button>
                ) : null}
                {callbackUrl ? <McpCallbackUrlField url={callbackUrl} /> : null}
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
