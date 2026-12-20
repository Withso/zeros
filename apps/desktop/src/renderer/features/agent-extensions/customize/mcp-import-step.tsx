// Import from other tools as a step of the Add drawer (Cust-MCP-Add-flows #4):
// one group per tool with its count, a row per server with its logo, address
// and sign-in, a box to pick it, servers already here unticked, and a new
// name when one clashes. Same scan and import as the Import dialog.

import { Button } from "../../../shared/ui/primitives/button";
import { Checkbox } from "../../../shared/ui/primitives/checkbox";
import { Input } from "../../../shared/ui";
import { MessageRow } from "../../../shared/ui/primitives/message-row";
import { SkeletonLine } from "../../../shared/ui/primitives/skeleton";
import { SideDrawerBody, SideDrawerFooter, SideDrawerHeader } from "../../../shared/ui/primitives/side-drawer";
import { SettingsList, SettingsRow } from "../../settings/settings-ui";
import type { DiscoveredMcpServerWire } from "../../../platform/bridge/workspace-bridge";
import { importKeyOf, useMcpImport } from "../mcp-import-dialog";
import { asString, transportOf, type RawServer } from "../mcp-server-model";
import { McpLogo } from "./mcp-logo";
import { mcpDisplayName } from "./mcp-logo-catalog";
import { urlWithoutScheme } from "./mcp-drawer-model";

/** The address a row shows: the host and path, or the command. */
function importAddress(server: DiscoveredMcpServerWire): string {
  return server.transport === "stdio" ? server.command ?? "" : server.url ? urlWithoutScheme(server.url) : "";
}

/** "host · Sign in" for a remote server, "command · Command" for a local one. */
export function importRowHint(server: DiscoveredMcpServerWire): string {
  if (server.transport === "stdio") return `${importAddress(server)} · Command`;
  const address = importAddress(server);
  const signIn = server.oauth ? "Sign in" : Object.keys(server.headers ?? {}).length ? "API key" : "No sign-in";
  return `${address} · ${signIn}`;
}

/** "URL" or "command" when this computer has a server by that name at
 * another address (Cust-MCP-Add-flows #4); null when one shares it, or none
 * is here to compare. */
export function otherAddress(found: DiscoveredMcpServerWire, here: readonly RawServer[]): "URL" | "command" | null {
  const named = here.filter((server) => asString(server.name) === found.name);
  if (!named.length) return null;
  const address = (server: { transport?: unknown; command?: unknown; args?: unknown; url?: unknown }) => server.transport === "stdio"
    ? [asString(server.command), ...(Array.isArray(server.args) ? server.args.map(asString) : [])].join(" ").trim()
    : urlWithoutScheme(asString(server.url).trim()).toLowerCase();
  const target = address(found);
  if (named.some((server) => (transportOf(server) === "stdio") === (found.transport === "stdio") && address(server) === target)) return null;
  return found.transport === "stdio" ? "command" : "URL";
}

/** A free name: the name with -2, -3… until nothing here uses it. */
export function freeImportName(name: string, taken: ReadonlySet<string>): string {
  for (let index = 2; ; index++) if (!taken.has(`${name}-${index}`)) return `${name}-${index}`;
}

export function McpImportStep({ onBack, onDone }: { onBack: () => void; onDone: () => void }) {
  const {
    sources, hasAny, importError, recovery, retry, refreshSettings, selected, toggle, imported, existingNames, existingServers,
    nameErrors, names, setNames, busy, selectedCount, canImport, handleImport,
  } = useMcpImport({ open: true, onClose: onDone });
  const groups = (sources ?? []).filter((source) => source.servers.length > 0 || source.warning);
  const renaming = groups.flatMap((source) => source.servers.filter((server) => selected.has(importKeyOf(source.source, server.name)) && existingNames.has(server.name)));
  // Why a ticked server gets a new name (Cust-MCP-Add-flows #4).
  const moved = renaming.filter((server) => otherAddress(server, existingServers));
  const renamedNote = moved.length === 1
    ? `This ${mcpDisplayName(moved[0] as unknown as RawServer) || moved[0]!.name} points at another ${otherAddress(moved[0]!, existingServers)} and its name is in use, so it gets a new name. `
    : moved.length > 1 ? "These point at other addresses and their names are in use, so they get new names. "
      : renaming.length ? "A name already in use gets a new one. " : "";

  return (
    <>
      <SideDrawerHeader title="Import from other tools" onBack={busy ? undefined : onBack} />
      <SideDrawerBody>
        {importError ? (
          <MessageRow tone="error" role="alert" flush
            actions={<Button variant="ghost" size="compact" onClick={() => void (recovery.error ? retry() : refreshSettings())}>Retry</Button>}>
            {importError}
          </MessageRow>
        ) : null}
        {!sources && !importError ? (
          <div aria-busy="true" className="flex flex-col gap-2">
            {["40%", "56%", "48%"].map((width) => <div key={width} aria-hidden className="flex h-10 items-center"><SkeletonLine style={{ width }} /></div>)}
          </div>
        ) : sources && !hasAny ? (
          <SettingsList><SettingsRow label={<span className="text-fg3">No MCP servers found in your other tools.</span>} /></SettingsList>
        ) : groups.map((source) => (
          <section key={source.source} aria-label={source.label} className="flex flex-col gap-2">
            <h3 className="text-fg1 m-0 flex items-center px-0.5 text-xs leading-4.5 font-medium">
              {source.label}
              <span className="text-fg3 ml-auto text-3xxs leading-4 font-normal">{source.servers.length}</span>
            </h3>
            {source.warning ? <MessageRow tone="warning" flush>{source.warning}</MessageRow> : null}
            <SettingsList>
              {source.servers.map((server) => {
                const key = importKeyOf(source.source, server.name);
                const done = imported.has(key);
                const ticked = selected.has(key) || done;
                const already = existingNames.has(server.name);
                const other = already ? otherAddress(server, existingServers) : null;
                const nameError = nameErrors.get(key);
                const pick = () => {
                  // A clashing name gets a free one as it is ticked.
                  if (!selected.has(key) && already && names[key] === undefined)
                    setNames((prior) => ({ ...prior, [key]: freeImportName(server.name, existingNames) }));
                  toggle(key);
                };
                const renaming = selected.has(key) && (!!nameError || names[key] !== undefined);
                // Box first, then the logo; a clashing pick gets its new name inline (frame #4).
                return (
                  <div key={key} className="flex flex-col">
                    <SettingsRow
                      leading={(
                        <span className="flex items-center gap-3">
                          <Checkbox aria-label={`Import ${server.name} from ${source.label}`} checked={ticked} disabled={done || busy} onChange={pick} />
                          <McpLogo server={server as unknown as RawServer} size="tile" />
                        </span>
                      )}
                      label={<span className={already && !other && !ticked ? "text-fg3" : undefined}>{server.name}</span>}
                      hint={done ? "Imported" : other ? `${importAddress(server)} · other ${other}` : already && !ticked ? "Already added" : importRowHint(server)}
                    >
                      {renaming ? (
                        <Input aria-label={`Import name for ${server.name} from ${source.label}`}
                          value={names[key] ?? server.name} disabled={busy} spellCheck={false}
                          onChange={(event) => { const value = event.target.value; setNames((prior) => ({ ...prior, [key]: value })); }}
                          className="text-fg1 w-32 font-sans text-xs" />
                      ) : null}
                    </SettingsRow>
                    {renaming && nameError ? <p role="alert" className="text-red-text m-0 pb-3 text-3xxs leading-4">{nameError}</p> : null}
                  </div>
                );
              })}
            </SettingsList>
          </section>
        ))}
        {hasAny ? (
          <p className="text-fg3 m-0 px-0.5 text-3xxs leading-4">
            {renamedNote}Imported servers go to This computer; API keys stay in this computer’s Keychain.
          </p>
        ) : null}
      </SideDrawerBody>
      <SideDrawerFooter>
        <Button variant="ghost" disabled={busy} onClick={onDone}>Cancel</Button>
        <Button variant="primary" loading={busy} disabled={!canImport} onClick={() => void handleImport()}>
          {selectedCount > 0 ? `Import ${selectedCount}` : "Import"}
        </Button>
      </SideDrawerFooter>
    </>
  );
}
