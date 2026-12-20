// The drawer's Accounts list (Cust-MCP-Accounts #1–#2, Cust-MCP-States #2,
// Cust-MCP-Repos #1, Cust-MCP-Roles #2): each account with its address and
// the repositories that use it, a Default pill, and a ··· menu with Set as
// default, Use for repositories… (a popover), Rename, Reconnect and Sign out;
// "+ Add account" at the end. Signing out of another account removes it;
// signing out of the only one confirms inline and keeps it, so the server
// stays and needs attention.

import { useRef, useState } from "react";
import { Ellipsis } from "lucide-react";

import { Input } from "../../../shared/ui";
import { Badge } from "../../../shared/ui/primitives/badge";
import { Button } from "../../../shared/ui/primitives/button";
import { Checkbox } from "../../../shared/ui/primitives/checkbox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../../../shared/ui/primitives/dropdown-menu";
import { IconButton } from "../../../shared/ui/primitives/icon-button";
import { MessageRow } from "../../../shared/ui/primitives/message-row";
import { Popover, PopoverAnchor, PopoverContent } from "../../../shared/ui/primitives/popover";
import { SkeletonLine } from "../../../shared/ui/primitives/skeleton";
import { SettingsAddRow, SettingsRow } from "../../settings/settings-ui";
import {
  mcpAccountRepositoryChoices,
  mcpAccountRows,
  onlyAccountText,
  type McpAccountInput,
  type McpAccountRepositoryInput,
} from "./mcp-accounts-model";

export interface McpAccountsActions {
  /** Sign in this account (again), in the browser. */
  onSignIn: (accountId: string) => void;
  /** Add an account and sign it in, in the browser. */
  onAdd: () => void;
  onMakeDefault: (accountId: string) => void;
  onRename: (accountId: string, label: string | null) => void;
  onRemove: (accountId: string) => void;
  /** Sign the only account out; it stays, needing sign-in. */
  onSignOut: (accountId: string) => void;
  /** Use this account in the repository, or return it to the Default. Absent: no repositories here. */
  onRepository?: (accountId: string, repository: string, use: boolean) => void;
}

export function McpAccountsList({ name, accounts, chosen = [], repositories, usedIn, disabled, signingIn, waitingFor = null, ownSignIn = false, actions }: {
  /** The server's display name. */
  name: string;
  accounts: readonly McpAccountInput[];
  chosen?: readonly McpAccountRepositoryInput[];
  /** The repositories "Use for repositories…" lists; `data` is undefined until read. */
  repositories?: { data: readonly { value: string; label: string }[] | undefined; error: string | null };
  /** The repositories the server is used in, where known; those no other account chose fall to the Default. */
  usedIn?: readonly { value: string; label: string }[];
  /** A write or another sign-in is under way, or the server can't change now. */
  disabled: boolean;
  /** This server is signing in now. */
  signingIn: boolean;
  /** Another server signing in now, by name: Add account waits for it (Cust-MCP-Signin #1). */
  waitingFor?: string | null;
  /** A member's accounts on a shared server: each is their own sign-in (Cust-MCP-Roles #2). */
  ownSignIn?: boolean;
  actions: McpAccountsActions;
}) {
  const rows = mcpAccountRows(accounts, chosen, repositories?.data ? new Map(repositories.data.map((repository) => [repository.value, repository.label])) : undefined, { ownSignIn, ...(usedIn ? { usedIn } : {}) });
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const [choosing, setChoosing] = useState<string | null>(null);
  const [confirmOnly, setConfirmOnly] = useState<string | null>(null);
  // "Use for repositories…" opens its popover from the menu, so the menu
  // leaves focus to it rather than to its trigger.
  const openingChoice = useRef(false);
  const only = rows.length === 1;
  const signOut = (id: string) => { if (only) setConfirmOnly(id); else actions.onRemove(id); };
  const saveName = () => {
    if (!renaming) return;
    const value = renaming.value.trim();
    actions.onRename(renaming.id, value ? value : null);
    setRenaming(null);
  };

  return (
    <>
      {rows.map((row) => {
        const choices = choosing === row.id && repositories?.data ? mcpAccountRepositoryChoices(repositories.data, rows, chosen, row.id) : [];
        return [
          renaming?.id === row.id ? (
            <form key={row.id} data-mcp-account={row.id} className="flex items-center gap-2" onSubmit={(event) => { event.preventDefault(); saveName(); }}>
              <Input aria-label={`Name for ${row.name}`} value={renaming.value} maxLength={128} autoFocus spellCheck={false}
                onChange={(event) => setRenaming({ id: row.id, value: event.target.value })} className="text-fg1 min-w-0 flex-1 font-sans text-xs" />
              <Button type="button" variant="ghost" size="compact" onClick={() => setRenaming(null)}>Cancel</Button>
              <Button type="submit" variant="primary" size="compact" disabled={disabled}>Save</Button>
            </form>
          ) : (
            // The list pads each of its rows, so the row inside doesn't again.
            <div key={row.id} data-mcp-account={row.id}>
              <SettingsRow className="min-h-0 py-0"
                // A square letter tile, as the drawer's logos are (Cust-MCP-Accounts #1).
                leading={<span aria-hidden="true" className="bg-selected-bg text-fg1 flex size-5 shrink-0 items-center justify-center rounded-sm text-2xxs leading-none font-medium select-none">{row.initial}</span>}
                label={row.name}
                hint={row.detail ?? undefined}
              >
                {row.isDefault ? (
                  <Badge variant="neutral" className="font-normal" data-mcp-account-default="">
                    <span aria-hidden="true" className="bg-green-text size-1.5 shrink-0 rounded-full" />Default
                  </Badge>
                ) : null}
                <Popover open={choosing === row.id && !!actions.onRepository} onOpenChange={(open) => { if (!open) setChoosing(null); }}>
                  <DropdownMenu>
                    <PopoverAnchor asChild>
                      <DropdownMenuTrigger asChild>
                        <IconButton label={`More for ${row.name}`} disabled={disabled}><Ellipsis /></IconButton>
                      </DropdownMenuTrigger>
                    </PopoverAnchor>
                    {/* Cust-MCP-States #2: Set as default, Use for repositories…, Rename, Reconnect, then Sign out. */}
                    <DropdownMenuContent align="end" onCloseAutoFocus={(event) => { if (openingChoice.current) { openingChoice.current = false; event.preventDefault(); } }}>
                      {row.isDefault ? null : <DropdownMenuItem onSelect={() => actions.onMakeDefault(row.id)}>Set as default</DropdownMenuItem>}
                      {actions.onRepository && !row.isDefault ? (
                        <DropdownMenuItem onSelect={() => { openingChoice.current = true; setChoosing(row.id); }}>Use for repositories…</DropdownMenuItem>
                      ) : null}
                      <DropdownMenuItem onSelect={() => setRenaming({ id: row.id, value: row.name })}>Rename</DropdownMenuItem>
                      <DropdownMenuItem disabled={signingIn} onSelect={() => actions.onSignIn(row.id)}>{row.signedIn ? "Reconnect" : "Sign in"}</DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem variant="destructive" onSelect={() => signOut(row.id)}>Sign out</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                  <PopoverContent align="end" size="sm" className="flex max-h-96 flex-col gap-1" data-mcp-account-repositories=""
                    aria-label={`Use ${row.name} in`}>
                    <p className="text-fg3 m-0 px-2 pt-1.5 pb-1 text-3xxs leading-4 font-medium">{`Use ${row.name} in`}</p>
                    {repositories?.error && !repositories.data ? <MessageRow tone="error" role="alert">{repositories.error}</MessageRow>
                      : !repositories?.data ? (
                        <div aria-busy="true" className="flex flex-col px-2">
                          {["46%", "34%"].map((width) => (
                            <div key={width} aria-hidden className="flex h-7 items-center"><SkeletonLine style={{ width }} /></div>
                          ))}
                        </div>
                      ) : (
                        <ul aria-label={`Use ${row.name} in`} className="m-0 flex list-none flex-col overflow-y-auto p-0">
                          {choices.map((choice) => (
                            <li key={choice.repository} className="flex min-h-7 items-center justify-between gap-2 px-2">
                              <Checkbox checked={choice.checked} disabled={disabled} label={choice.label}
                                onChange={() => actions.onRepository?.(row.id, choice.repository, !choice.checked)} />
                              {choice.other ? <span className="text-fg3 min-w-0 truncate text-3xxs leading-4">{choice.other}</span> : null}
                            </li>
                          ))}
                          {choices.length === 0 ? <li className="text-fg3 px-2 text-3xxs leading-4">No repositories yet.</li> : null}
                        </ul>
                      )}
                    <div className="border-border2 mt-1 border-t px-2 pt-2 pb-1.5">
                      <p className="text-fg3 m-0 text-3xxs leading-4">Other repositories use the default. Ticking one moves it from another account.</p>
                    </div>
                  </PopoverContent>
                </Popover>
              </SettingsRow>
            </div>
          ),
          confirmOnly === row.id ? (
            // Cust-MCP-Accounts #2: its own block under the account, Sign out in red.
            <div key={`${row.id}:sign-out`} role="group" aria-label={`Sign out of ${row.name}`} className="flex flex-col gap-2" data-mcp-only-account="">
              <p className="text-fg2 m-0 text-xs leading-4.5">{onlyAccountText(name)}</p>
              <div className="flex items-center justify-end gap-2">
                <Button variant="ghost" size="compact" onClick={() => setConfirmOnly(null)}>Cancel</Button>
                <Button variant="destructive" size="compact" disabled={disabled} onClick={() => { setConfirmOnly(null); actions.onSignOut(row.id); }}>Sign out</Button>
              </div>
            </div>
          ) : null,
        ];
      })}
      {confirmOnly ? null : (
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <SettingsAddRow label="Add account" disabled={disabled || signingIn} onClick={actions.onAdd} />
          </div>
          {waitingFor ? <span className="text-fg3 shrink-0 text-3xxs leading-4" data-mcp-add-account-waiting="">{`Finish ${waitingFor}’s sign-in first`}</span> : null}
        </div>
      )}
    </>
  );
}
