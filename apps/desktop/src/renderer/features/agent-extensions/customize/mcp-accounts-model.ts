// The drawer's Accounts list (Cust-MCP-Accounts #1, Cust-MCP-States #2,
// Cust-MCP-Repos #1): a server holds several accounts with one Default, and a
// repository uses exactly one of them, so tool names never clash. Plain data
// in, rows out; the drawer and the page do the writes.

/** One account as the control plane lists it. */
export interface McpAccountInput {
  id: string;
  label: string | null;
  identity: string | null;
  isDefault: boolean;
  status: "connected" | "needs-auth";
}
/** The account a repository chose; any other repository uses the Default. */
export interface McpAccountRepositoryInput {
  repository: string;
  accountId: string;
}

export interface McpAccountRow {
  id: string;
  /** Its label, else the provider's address or name, else a numbered name. */
  name: string;
  /** The letter in its avatar. */
  initial: string;
  /** The address under a label, which repositories use it, or that it needs sign-in. */
  detail: string | null;
  isDefault: boolean;
  signedIn: boolean;
  /** Repositories that chose this account, by name. */
  repositories: string[];
}

/** The account a sign-in is for (mcp-sign-in.ts): its own name, if it has one
 * yet, and whether it is the Default. `added`: it was just added. */
export function signInAccount(accounts: readonly McpAccountInput[] | undefined, accountId: string, added = false): { name: string | null; isDefault: boolean; added?: boolean } {
  const account = accounts?.find((row) => row.id === accountId);
  return { name: account?.label ?? account?.identity ?? null, isDefault: account?.isDefault === true, ...(added ? { added } : {}) };
}

const repositoryName = (repository: string) => repository.split("/").pop() || repository;

/** "zeros, okit"; a long list ends with how many more: "a, b and 3 more". */
function repositoryNames(repositories: readonly string[]): string {
  const names = repositories.map(repositoryName);
  return names.length <= 3 ? names.join(", ") : `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}

/** The rows, Default first, as the list shows them. `labels` names repositories chosen by id (This computer).
 * `ownSignIn`: a member's accounts on a shared server, each their own sign-in (Cust-MCP-Roles #2).
 * `usedIn`: the repositories the server is used in, where known: those no other account chose fall to the
 * Default, which names them too (Cust-MCP-Drawer #1, "used in Zeros, Okit"). */
export function mcpAccountRows(accounts: readonly McpAccountInput[], chosen: readonly McpAccountRepositoryInput[] = [],
  labels?: ReadonlyMap<string, string>, options: { ownSignIn?: boolean; usedIn?: readonly { value: string; label: string }[] } = {}): McpAccountRow[] {
  const ordered = [...accounts].sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  const holders = new Map(chosen.map((row) => [row.repository.toLowerCase(), row.accountId]));
  return ordered.map((account, index) => {
    const name = account.label ?? account.identity ?? (account.isDefault ? "Default account" : `Account ${index + 1}`);
    const own = chosen.filter((row) => row.accountId === account.id);
    const repositories = own.map((row) => labels?.get(row.repository) ?? row.repository).sort();
    // The Default signs in wherever the server is used and no other account was
    // chosen. With one account that only repeats Used in, so it says nothing.
    const usedIn = account.isDefault && accounts.length > 1 ? options.usedIn : undefined;
    const shown = !usedIn ? repositories : [
      ...usedIn.filter((repository) => { const holder = holders.get(repository.value.toLowerCase()); return !holder || holder === account.id; })
        .map((repository) => repository.label),
      ...own.filter((row) => !usedIn.some((repository) => repository.value.toLowerCase() === row.repository.toLowerCase()))
        .map((row) => labels?.get(row.repository) ?? row.repository).sort(),
    ];
    const parts = [
      account.label && account.identity ? account.identity : null,
      options.ownSignIn ? "your own sign-in" : null,
      account.status === "connected" ? null : "Not signed in",
      shown.length ? `used in ${repositoryNames(shown)}` : null,
    ].filter((part): part is string => !!part);
    return {
      id: account.id, name, initial: [...name.trim()][0]?.toUpperCase() ?? "?",
      detail: parts.length ? parts.join(" · ") : null, isDefault: account.isDefault,
      signedIn: account.status === "connected", repositories,
    };
  });
}

export interface McpAccountRepositoryChoice {
  repository: string;
  label: string;
  /** This account signs in there. */
  checked: boolean;
  /** Another account that signs in there now, by name; ticking moves it here. */
  other: string | null;
}

/** "Use for repositories…" (Cust-MCP-Repos #1): every repository, ticked
 * where this account signs in, with the other account that holds it. */
export function mcpAccountRepositoryChoices(
  repositories: readonly { value: string; label: string }[],
  rows: readonly McpAccountRow[],
  chosen: readonly McpAccountRepositoryInput[],
  accountId: string,
): McpAccountRepositoryChoice[] {
  const names = new Map(rows.map((row) => [row.id, row.name]));
  const byRepository = new Map(chosen.map((row) => [row.repository.toLowerCase(), row.accountId]));
  const seen = new Set<string>();
  const choices: McpAccountRepositoryChoice[] = [];
  for (const repository of repositories) {
    const key = repository.value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const holder = byRepository.get(key);
    choices.push({ repository: repository.value, label: repository.label, checked: holder === accountId,
      other: holder && holder !== accountId ? names.get(holder) ?? null : null });
  }
  return choices;
}

/** Signing out of the only account (Cust-MCP-Accounts #2): the server stays and needs attention. */
export function onlyAccountText(name: string): string {
  return `This is ${name}’s only account. Agents lose its tools until you sign in again.`;
}
