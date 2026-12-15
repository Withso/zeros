// The Add drawer (Cust-MCP-Add): a paste box for a URL, command or
// configuration and a Custom server row, each opening the server's form as a
// second step with Back; Import from other tools on This computer only (D28).
// An address another view already has asks first (D37).

import { useId, useState, type ReactNode } from "react";
import { Download, Plus, Search } from "lucide-react";

import { InputGroup, InputGroupAddon, InputGroupInput } from "../../../shared/ui/primitives/input-group";
import { Button } from "../../../shared/ui/primitives/button";
import { MessageRow } from "../../../shared/ui/primitives/message-row";
import { SegmentedControl } from "../../../shared/ui/primitives/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../../shared/ui/primitives/select";
import { SideDrawerBody, SideDrawerFooter, SideDrawerHeader } from "../../../shared/ui/primitives/side-drawer";
import { SettingsField, SettingsLinkRow, SettingsList, SettingsRow } from "../../settings/settings-ui";
import { Checkbox } from "../../../shared/ui/primitives/checkbox";
import { parseMcpConfiguration } from "../mcp-configuration-import";
import { mcpDraftError } from "../mcp-form-save";
import { secureDraftFromServer, serverFromDraft, type Draft, type RawServer } from "../mcp-server-model";
import { connectionDraftFrom, McpConnectionForm, usableConnectionDraft } from "./mcp-connection-form";
import { catalogForHost, type McpCatalogEntry } from "./mcp-logo-catalog";
import { McpImportStep } from "./mcp-import-step";
import { McpLogo } from "./mcp-logo";
import { urlWithoutScheme } from "./mcp-drawer-model";
import type { McpAddressEntry } from "./customize-view-model";

/** A new remote server signs in by default (Cust-MCP-Add-flows #2). */
function newDraft(): Draft {
  return { ...secureDraftFromServer(null), transport: "http", auth: "oauth" };
}

type AddOwner = "organization" | "user";

/** A row's 28px icon tile, as the server rows draw their logos. */
function RowIcon({ children }: { children: ReactNode }) {
  return <span aria-hidden="true" className="bg-selected-bg text-fg2 flex size-7 shrink-0 items-center justify-center rounded-md [&_svg]:size-3.5">{children}</span>;
}

export function McpAddDrawerContent({ targetLabel, targetHint, takenNames, canImport, initialStep, thisComputerOption, thisComputerNote, findDuplicate, onAdd, onCancel, owner, owners, onOwnerChange }: {
  /** The view the server is added to. */
  targetLabel: string;
  /** Who gets it there, after "Adds to <view>:". */
  targetHint?: string;
  /** A repository view, for someone who can share: who the server is for. */
  owner?: AddOwner;
  owners?: readonly { value: AddOwner; label: string }[];
  onOwnerChange?: (owner: AddOwner) => void;
  takenNames: ReadonlySet<string>;
  canImport: boolean;
  /** Opens on Import from other tools (the first-run offer). */
  initialStep?: "import";
  findDuplicate: (server: RawServer) => McpAddressEntry | null;
  /** Myself: "Install for: This computer only" (Cust-MCP-Add-flows #2). */
  thisComputerOption?: boolean;
  /** The note when This computer only is ticked, if not the This computer view's. */
  thisComputerNote?: string;
  /** Resolves true once the server is saved; `thisComputer` when it goes to This computer instead. */
  onAdd: (draft: Draft, where: { thisComputer: boolean }) => Promise<boolean>;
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
  // A pasted address waits on the first step: a known product first, then
  // "Add as a custom server" (Cust-MCP-Add-flows #1).
  const [found, setFound] = useState<{ server: RawServer; entry: McpCatalogEntry | null } | null>(null);

  // Two steps (Cust-MCP-Add, Cust-MCP-Add-flows): the paste box and Custom
  // server, then the server's form, with Back.
  const [step, setStep] = useState<"pick" | "custom" | "import">(() => (initialStep === "import" && canImport ? "import" : "pick"));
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

  const submit = async (force: boolean) => {
    const draft = usableConnectionDraft(connection);
    const problem = mcpDraftError(draft, new Set(takenNames));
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
    try { saved = await onAdd(draft, { thisComputer: !!thisComputerOption && thisComputer }); }
    finally { if (!saved) setSaving(false); }
  };

  const note = thisComputerOption && thisComputer && step === "custom"
    ? thisComputerNote ?? "Adds to This computer: only on this computer, in every organization."
    : `Adds to ${targetLabel}${targetHint ? `: ${targetHint}` : "."}`;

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
              {found.entry ? (
                <section aria-label="Found" className="flex flex-col gap-2">
                  <h3 className="text-fg1 m-0 px-0.5 text-xs leading-4.5 font-medium">Found</h3>
                  <SettingsList>
                    <SettingsRow label={found.entry.name} hint={`${new URL(String(found.server.url)).hostname} · known server`}
                      leading={<McpLogo server={found.server} size="tile" />}>
                      <Button variant="secondary" size="compact" onClick={() => { fill({ ...found.server, name: found.entry!.id }); setCandidates([]); setStep("custom"); }}>Add</Button>
                    </SettingsRow>
                  </SettingsList>
                </section>
              ) : null}
              <SettingsList>
                <SettingsLinkRow label="Add as a custom server" hint={<span className="font-mono">{urlWithoutScheme(String(found.server.url))}</span>}
                  leading={<RowIcon><Plus /></RowIcon>}
                  onClick={() => { fill(found.server); setCandidates([]); setStep("custom"); }} />
              </SettingsList>
              <p className="text-fg3 m-0 px-0.5 text-3xxs leading-4">Pasting JSON or TOML from another tool lists every server it holds, ready to import.</p>
            </>
          ) : null}
          {owner && owners && onOwnerChange ? (
            <SettingsList>
              <SettingsRow label="Owner" hint="Who manages it">
                <SegmentedControl aria-label="Add for" value={owner} options={owners} onValueChange={onOwnerChange} />
              </SettingsRow>
            </SettingsList>
          ) : null}
          <SettingsList>
            <SettingsLinkRow label="Custom server" hint="A URL or a command" leading={<RowIcon><Plus /></RowIcon>}
              onClick={() => { setConnection(connectionDraftFrom(newDraft())); setDuplicate(null); setError(null); setCandidates([]); setStep("custom"); }} />
            {canImport ? (
              <SettingsLinkRow label="Import from other tools" hint="Cursor, Claude Code and more" leading={<RowIcon><Download /></RowIcon>} onClick={() => { setError(null); setStep("import"); }} />
            ) : null}
          </SettingsList>
          <p className="text-fg3 m-0 px-0.5 text-3xxs leading-4">{note}</p>
        </SideDrawerBody>
      </>
    );
  }

  return (
    <>
      <SideDrawerHeader title="Custom server" onBack={() => { setStep("pick"); setError(null); setDuplicate(null); }} />
      <SideDrawerBody>
        {candidates.length > 1 ? (
          <Select value={candidate} onValueChange={(value) => { setCandidate(value); fill(candidates[Number(value)]!); }}>
            <SelectTrigger aria-label="Server to add"><SelectValue /></SelectTrigger>
            <SelectContent>
              {candidates.map((server, index) => <SelectItem value={String(index)} key={index}>{String(server.name)}</SelectItem>)}
            </SelectContent>
          </Select>
        ) : null}
        <section aria-label="Custom server" className="flex flex-col gap-4">
          <McpConnectionForm value={connection} onChange={(next) => { setConnection(next); setDuplicate(null); }} disabled={saving} />
          {thisComputerOption ? (
            <SettingsField label="Install for" className="py-0">
              <Checkbox checked={thisComputer} disabled={saving} onChange={() => setThisComputer((value) => !value)}
                label="This computer only" hint="Off: Myself, runs here and in your cloud chats" />
            </SettingsField>
          ) : null}
        </section>
        <p className="text-fg3 m-0 px-0.5 text-3xxs leading-4">{note}</p>
      </SideDrawerBody>
      <SideDrawerFooter className="flex-col items-stretch">
        {error ? <MessageRow tone="error" role="alert" flush>{error}</MessageRow> : null}
        {duplicate ? (
          <MessageRow
            tone="warning"
            role="alert"
            flush
            actions={(
              <>
                <Button variant="ghost" size="compact" onClick={() => setDuplicate(null)}>Cancel</Button>
                <Button variant="ghost" size="compact" onClick={() => void submit(true)}>Add anyway</Button>
              </>
            )}
          >
            {`Already in ${duplicate.viewLabel} as ${String(duplicate.server.name)}.`}
          </MessageRow>
        ) : null}
        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" onClick={onCancel} disabled={saving}>Cancel</Button>
          <Button variant="primary" loading={saving} disabled={!!duplicate} onClick={() => void submit(false)}>
            {connection.draft.transport !== "stdio" && connection.draft.auth === "oauth" ? "Add and sign in" : "Add"}
          </Button>
        </div>
      </SideDrawerFooter>
    </>
  );
}
