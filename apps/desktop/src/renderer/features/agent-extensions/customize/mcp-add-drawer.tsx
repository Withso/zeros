// The Add drawer: paste a URL, command or configuration to fill the custom
// server form, or fill it by hand; Import from other tools on This computer
// only (D28). An address another view already has asks first (D37).

import { useId, useState } from "react";

import { Input } from "../../../shared/ui";
import { Button } from "../../../shared/ui/primitives/button";
import { MessageRow } from "../../../shared/ui/primitives/message-row";
import { SegmentedControl } from "../../../shared/ui/primitives/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../../shared/ui/primitives/select";
import { SideDrawerBody, SideDrawerFooter, SideDrawerHeader } from "../../../shared/ui/primitives/side-drawer";
import { SettingsField, SettingsRow } from "../../settings/settings-ui";
import { parseMcpConfiguration } from "../mcp-configuration-import";
import { mcpDraftError } from "../mcp-form-save";
import { secureDraftFromServer, serverFromDraft, type Draft, type RawServer } from "../mcp-server-model";
import { connectionDraftFrom, McpConnectionForm, usableConnectionDraft } from "./mcp-connection-form";
import type { McpAddressEntry } from "./customize-view-model";

function newDraft(): Draft {
  return { ...secureDraftFromServer(null), transport: "http", auth: "none" };
}

type AddOwner = "organization" | "user";

export function McpAddDrawerContent({ targetLabel, takenNames, canImport, onImport, findDuplicate, onAdd, onCancel, owner, owners, onOwnerChange }: {
  /** The view the server is added to, for the title. */
  targetLabel: string;
  /** A repository view, for someone who can share: who the server is for. */
  owner?: AddOwner;
  owners?: readonly { value: AddOwner; label: string }[];
  onOwnerChange?: (owner: AddOwner) => void;
  takenNames: ReadonlySet<string>;
  canImport: boolean;
  onImport: () => void;
  findDuplicate: (server: RawServer) => McpAddressEntry | null;
  /** Resolves true once the server is saved. */
  onAdd: (draft: Draft) => Promise<boolean>;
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

  const fill = (server: RawServer) => {
    setConnection(connectionDraftFrom(secureDraftFromServer(server)));
    setDuplicate(null);
    setError(null);
  };
  const parse = (text: string) => {
    if (!text.trim()) return;
    const result = parseMcpConfiguration(text);
    if (result.error || !result.servers.length) { setError(result.error ?? "Nothing to add in that text."); return; }
    setCandidates(result.servers);
    setCandidate("0");
    fill(result.servers[0]!);
    setPaste("");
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
    try { await onAdd(draft); }
    finally { setSaving(false); }
  };

  return (
    <>
      <SideDrawerHeader title={`Add to ${targetLabel}`} />
      <SideDrawerBody>
        {owner && owners && onOwnerChange ? (
          <SettingsRow label="For" hint="Only in this repository.">
            <SegmentedControl aria-label="Add for" value={owner} options={owners} disabled={saving} onValueChange={onOwnerChange} />
          </SettingsRow>
        ) : null}
        <SettingsField label="Paste a URL or command" htmlFor={`${id}-paste`} hint="MCP JSON and Codex TOML work too.">
          <Input
            id={`${id}-paste`}
            value={paste}
            placeholder="https://mcp.example.com/mcp"
            className="text-fg1 font-sans text-xs"
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => setPaste(event.target.value)}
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
        </SettingsField>
        {candidates.length > 1 ? (
          <Select value={candidate} onValueChange={(value) => { setCandidate(value); fill(candidates[Number(value)]!); }}>
            <SelectTrigger aria-label="Server to add"><SelectValue /></SelectTrigger>
            <SelectContent>
              {candidates.map((server, index) => <SelectItem value={String(index)} key={index}>{String(server.name)}</SelectItem>)}
            </SelectContent>
          </Select>
        ) : null}
        <section aria-label="Custom server" className="flex flex-col gap-2">
          <h3 className="text-fg1 m-0 text-xs leading-4.5 font-medium">Custom server</h3>
          <McpConnectionForm value={connection} onChange={(next) => { setConnection(next); setDuplicate(null); }} disabled={saving} />
        </section>
        {canImport ? (
          <section aria-label="Import" className="flex items-center justify-between gap-4">
            <div className="flex min-w-0 flex-col gap-0.5">
              <h3 className="text-fg1 m-0 text-xs leading-4.5 font-medium">Import</h3>
              <p className="text-fg3 m-0 text-3xxs leading-4">From your other tools.</p>
            </div>
            <Button variant="secondary" size="compact" onClick={onImport}>Import…</Button>
          </section>
        ) : null}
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
          <Button variant="primary" loading={saving} disabled={!!duplicate} onClick={() => void submit(false)}>Add server</Button>
        </div>
      </SideDrawerFooter>
    </>
  );
}
