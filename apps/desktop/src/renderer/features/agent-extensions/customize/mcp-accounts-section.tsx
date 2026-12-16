// The drawer's Accounts list (Cust-MCP-Accounts #1–#2, Cust-MCP-States #2,
// Cust-MCP-Repos #1, Cust-MCP-Roles #2): each account with its address and
// the repositories that use it, a Default pill, and a ··· menu with Sign in
// again, Make default, Use for repositories…, Rename and Remove; Add account
// at the end. Removing the only account confirms inline and signs it out, so
// the server stays and needs attention.

import { useState } from "react";
import { Ellipsis } from "lucide-react";

import { Input } from "../../../shared/ui";
import { Avatar, AvatarFallback } from "../../../shared/ui/primitives/avatar";
import { Badge } from "../../../shared/ui/primitives/badge";
import { Button } from "../../../shared/ui/primitives/button";
import { Checkbox } from "../../../shared/ui/primitives/checkbox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../../../shared/ui/primitives/dropdown-menu";
import { IconButton } from "../../../shared/ui/primitives/icon-button";
import { MessageRow } from "../../../shared/ui/primitives/message-row";
import { SkeletonLine } from "../../../shared/ui/primitives/skeleton";
import { SettingsRow } from "../../settings/settings-ui";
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

export function McpAccountsList({ name, accounts, chosen = [], repositories, disabled, signingIn, actions }: {
  /** The server's display name. */
  name: string;
  accounts: readonly McpAccountInput[];
  chosen?: readonly McpAccountRepositoryInput[];
  /** The repositories "Use for repositories…" lists; `data` is undefined until read. */
  repositories?: { data: readonly { value: string; label: string }[] | undefined; error: string | null };
  /** A write or another sign-in is under way, or the server can't change now. */
  disabled: boolean;
  /** This server is signing in now. */
  signingIn: boolean;
  actions: McpAccountsActions;
}) {
  const rows = mcpAccountRows(accounts, chosen, repositories?.data ? new Map(repositories.data.map((repository) => [repository.value, repository.label])) : undefined);
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const [choosing, setChoosing] = useState<string | null>(null);
  const [confirmOnly, setConfirmOnly] = useState<string | null>(null);
  const only = rows.length === 1;
  const remove = (id: string) => { if (only) setConfirmOnly(id); else actions.onRemove(id); };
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
        return (
          <div key={row.id} className="flex flex-col" data-mcp-account={row.id}>
            {renaming?.id === row.id ? (
              <form className="flex items-center gap-2 py-2.5" onSubmit={(event) => { event.preventDefault(); saveName(); }}>
                <Input aria-label={`Name for ${row.name}`} value={renaming.value} maxLength={128} autoFocus spellCheck={false}
                  onChange={(event) => setRenaming({ id: row.id, value: event.target.value })} className="text-fg1 min-w-0 flex-1 font-sans text-xs" />
                <Button type="button" variant="ghost" size="compact" onClick={() => setRenaming(null)}>Cancel</Button>
                <Button type="submit" variant="primary" size="compact" disabled={disabled}>Save</Button>
              </form>
            ) : (
              <SettingsRow
                leading={<Avatar size="sm" aria-hidden="true"><AvatarFallback>{row.initial}</AvatarFallback></Avatar>}
                label={row.name}
                hint={row.detail ?? undefined}
              >
                {row.isDefault ? <Badge variant="neutral" className="font-normal" data-mcp-account-default="">Default</Badge> : null}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <IconButton label={`More for ${row.name}`} disabled={disabled}><Ellipsis /></IconButton>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem disabled={signingIn} onSelect={() => actions.onSignIn(row.id)}>{row.signedIn ? "Sign in again" : "Sign in"}</DropdownMenuItem>
                    {row.isDefault ? null : <DropdownMenuItem onSelect={() => actions.onMakeDefault(row.id)}>Make default</DropdownMenuItem>}
                    {actions.onRepository && !row.isDefault ? (
                      <DropdownMenuItem onSelect={() => setChoosing(row.id)}>Use for repositories…</DropdownMenuItem>
                    ) : null}
                    <DropdownMenuItem onSelect={() => setRenaming({ id: row.id, value: row.name })}>Rename</DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem variant="destructive" onSelect={() => remove(row.id)}>Remove</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </SettingsRow>
            )}
            {choosing === row.id && actions.onRepository ? (
              <div role="group" aria-label={`Use ${row.name} in`} className="flex flex-col gap-2 pb-3" data-mcp-account-repositories="">
                <p className="text-fg3 m-0 text-3xxs leading-4">{`Use ${row.name} in`}</p>
                {repositories?.error && !repositories.data ? <MessageRow tone="error" role="alert" flush>{repositories.error}</MessageRow>
                  : !repositories?.data ? (
                    <div aria-busy="true" className="flex flex-col">
                      {["46%", "34%"].map((width) => (
                        <div key={width} aria-hidden className="flex h-8 items-center"><SkeletonLine style={{ width }} /></div>
                      ))}
                    </div>
                  ) : (
                    <ul aria-label={`Use ${row.name} in`} className="m-0 flex max-h-64 list-none flex-col overflow-y-auto p-0">
                      {choices.map((choice) => (
                        <li key={choice.repository} className="flex min-h-8 items-center justify-between gap-2">
                          <Checkbox checked={choice.checked} disabled={disabled} label={choice.label}
                            onChange={() => actions.onRepository?.(row.id, choice.repository, !choice.checked)} />
                          {choice.other ? <span className="text-fg3 min-w-0 truncate text-3xxs leading-4">{choice.other}</span> : null}
                        </li>
                      ))}
                      {choices.length === 0 ? <li className="text-fg3 text-3xxs leading-4">No repositories yet.</li> : null}
                    </ul>
                  )}
                <p className="text-fg3 m-0 text-3xxs leading-4">Other repositories use the default. Ticking one moves it from another account.</p>
                <Button variant="secondary" size="compact" className="self-end" onClick={() => setChoosing(null)}>Done</Button>
              </div>
            ) : null}
            {confirmOnly === row.id ? (
              <div role="group" aria-label={`Sign out of ${row.name}`} className="flex flex-col gap-2 pb-3" data-mcp-only-account="">
                <p className="text-fg2 m-0 text-xs leading-4.5">{onlyAccountText(name)}</p>
                <div className="flex items-center justify-end gap-2">
                  <Button variant="ghost" size="compact" onClick={() => setConfirmOnly(null)}>Cancel</Button>
                  <Button variant="primary" size="compact" disabled={disabled} onClick={() => { setConfirmOnly(null); actions.onSignOut(row.id); }}>Sign out</Button>
                </div>
              </div>
            ) : null}
          </div>
        );
      })}
      <div className="flex py-2.5">
        <Button variant="ghost" size="compact" disabled={disabled || signingIn} onClick={actions.onAdd}>Add account</Button>
      </div>
    </>
  );
}
