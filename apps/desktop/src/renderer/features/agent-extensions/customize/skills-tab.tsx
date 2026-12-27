// ──────────────────────────────────────────────────────────
// Customize redesign: the Skills tab
// ──────────────────────────────────────────────────────────
//
// "Skills on this computer" (D27): your Zeros skills (the user library),
// each with its Used in, Needs attention for a SKILL.md that can't be read or
// should be repaired, then read-only (D15): Also on this computer (the
// repository chosen in the MCP view picker: its .zeros/skills, which win over
// yours there, and other tools' skills) and Built into Zeros. Reads are keyed
// server state through the shared extension cache (RULES §4): the Zeros
// libraries by layer, other tools' skills by provider, layer and account
// revision, local declarations only so no provider process starts. Requests name no workspace, so they reach the
// Mac engine whichever workspace tab is active (D14). Refreshes on window
// focus and on DB_CHANGED(settings), as the legacy page does.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Book, Lock, Plus, RefreshCw } from "lucide-react";
import {
  extensionProviders,
  type ExtensionEntry,
  type ExtensionInventory,
  type ExtensionQuery,
  type ZerosSkillInput,
} from "@zeros/protocol/agent-extensions";

import { cn } from "../../../shared/ui/cn";
import { Button } from "../../../shared/ui/primitives/button";
import { Switch } from "../../../shared/ui/primitives/switch";
import { ListRow } from "../../../shared/ui/primitives/list-row";
import { MessageRow } from "../../../shared/ui/primitives/message-row";
import { SkeletonLine } from "../../../shared/ui/primitives/skeleton";
import { toast } from "../../../shared/ui/primitives/elements";
import { useBridge, useBridgeStatus } from "../../../platform/bridge/use-bridge";
import { workspaceOp } from "../../../platform/bridge/workspace-bridge";
import { runtimeExecutionKey } from "../../../platform/bridge/ws-client";
import { canOpenPathLocally, revealInFinder } from "../../../platform/app";
import { openWorkspaceFile } from "../../../shell/workbench/file-download";
import { providerAuthRevision, subscribeProviderAuth } from "../../../platform/provider-auth-state";
import { useRecoveringRead } from "../../../state/use-recovering-read";
import { createExtensionResource, extensionResource } from "../extensions-cache";
import { AttentionDot } from "./customize-view-picker";
import { ListSection } from "./list-section";
import { CUSTOMIZE_ROW, CUSTOMIZE_ROW_QUIET_TEXT } from "./row-text";
import { ReadOnlySkillDrawerContent, SkillDrawerContent } from "./skill-drawer";
import { copyInput, mineKey, skillLists, skillRowLine, skillWhere, type SkillRepository, type SkillRow } from "./skills-view-model";

const NATIVE_SKILL_PROVIDERS = extensionProviders("skills").filter((provider) => provider !== "zeros");
/** How long a removed skill can be put back. */
const UNDO_TOAST_MS = 6000;
const disconnected = createExtensionResource(() => Promise.reject(new Error("Connect to the local engine to view skills.")));

type Opened = { kind: "skill"; owner: string; key: string } | { kind: "new"; owner: string };

/** Moves focus between the tab's rows with ↑ ↓ Home End. */
function moveFocus(container: HTMLElement | null, from: Element, key: string): boolean {
  if (!container || !["ArrowDown", "ArrowUp", "Home", "End"].includes(key)) return false;
  const rows = [...container.querySelectorAll<HTMLElement>("[data-skill-row]")];
  const index = rows.indexOf(from as HTMLElement);
  const next = key === "Home" ? rows[0] : key === "End" ? rows.at(-1)
    : key === "ArrowDown" ? rows[Math.min(rows.length - 1, index + 1)] : rows[Math.max(0, index - 1)];
  next?.focus();
  return !!next;
}

export interface CustomizeSkills {
  /** The tab's content. */
  list: ReactNode;
  /** The open drawer's content, or null. */
  drawer: ReactNode;
  close: () => void;
  returnFocus: () => HTMLElement | null;
}

const NO_REPOSITORIES: readonly SkillRepository[] = [];

export function useCustomizeSkills({ repoRoot, repositories = NO_REPOSITORIES, organizationName = null, active }: {
  /** The page's local repository view, if any: its skills are listed read-only. */
  repoRoot?: string;
  /** This computer's repositories, for Used in. */
  repositories?: readonly SkillRepository[];
  /** The organization whose skills come later, if any (Set-Prop-customize-skills #1). */
  organizationName?: string | null;
  /** The Skills tab shows on a visible page. */
  active: boolean;
}): CustomizeSkills {
  const bridge = useBridge();
  const status = useBridgeStatus();
  const execution = useSyncExternalStore(
    useCallback((changed: () => void) => bridge?.onExecutionIdentityChange(changed) ?? (() => {}), [bridge]),
    useCallback(() => bridge ? runtimeExecutionKey(bridge.executionIdentity) : "", [bridge]),
  );
  const isLocal = !!bridge && bridge.executionIdentity.kind === "local";
  const connected = status === "connected";
  const resource = bridge && isLocal ? extensionResource(bridge) : disconnected;
  // Other tools' inventories are keyed by the provider account revision.
  useSyncExternalStore(subscribeProviderAuth, providerAuthRevision, providerAuthRevision);

  // Yours: the user library, whichever view the page is in.
  const query = useMemo((): ExtensionQuery => ({ category: "skills", provider: "zeros" }), []);
  const key = isLocal ? resource.key(query) : null;
  const read = useRecoveringRead(resource.cache, key, resource.fetch, { enabled: active && connected, connected, maxAgeMs: 30_000 });
  // The repository's own .zeros/skills, read-only under Also on this computer.
  const repoKey = isLocal && repoRoot ? resource.key({ category: "skills", provider: "zeros", repoRoot }) : null;
  const repoRead = useRecoveringRead(resource.cache, repoKey, resource.fetch, { enabled: active && connected && !!repoRoot, connected, maxAgeMs: 30_000 });
  const repoData = repoRoot ? repoRead.data as ExtensionInventory | undefined : undefined;
  // Fixed length: one read per native provider, each skipped quietly when it fails.
  const natives = NATIVE_SKILL_PROVIDERS.map((provider) => {
    const nativeKey = isLocal ? resource.key({ category: "skills", provider, localOnly: true, ...(repoRoot ? { repoRoot } : {}) }) : null;
    // eslint-disable-next-line react-hooks/rules-of-hooks -- a constant provider list
    const nativeRead = useRecoveringRead(resource.cache, nativeKey, resource.fetch, { enabled: active && connected, connected, maxAgeMs: 60_000 });
    return { provider, inventory: nativeRead.data as ExtensionInventory | undefined };
  });
  const nativeData = natives.map((native) => native.inventory);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by each inventory's identity
  const lists = useMemo(() => skillLists(read.data, natives, repoData), [read.data, repoData, ...nativeData]);

  useEffect(() => {
    if (!bridge || !active || !isLocal) return;
    const off = bridge.on("DB_CHANGED", (message) => {
      if ((message as { kinds?: string[] }).kinds?.includes("settings")) resource.cache.invalidateAll();
    });
    const onFocus = () => { if (document.visibilityState !== "hidden") resource.cache.invalidateAll(); };
    window.addEventListener("focus", onFocus);
    return () => { off(); window.removeEventListener("focus", onFocus); };
  }, [bridge, active, isLocal, resource]);

  // ── The drawer, tied to its layer and engine connection ──
  const owner = JSON.stringify([execution, repoRoot ?? null]);
  const [opened, setOpened] = useState<Opened | null>(null);
  useEffect(() => { if (opened && opened.owner !== owner) setOpened(null); }, [opened, owner]);
  const all = useMemo(() => [...lists.attention, ...lists.mine, ...lists.builtIn, ...lists.other], [lists]);
  const openRow = opened?.kind === "skill" && opened.owner === owner ? all.find((row) => row.key === opened.key) ?? null : null;
  // A skill removed elsewhere closes its drawer once the list has settled; a
  // Zeros skill being edited stays open to report "Removed on disk".
  const settled = !!read.data && !read.loading;
  const lastRow = useRef<SkillRow | null>(null);
  if (openRow) lastRow.current = openRow;
  const gone = opened?.kind === "skill" && !openRow && lastRow.current?.key === opened.key && lastRow.current.group === "mine"
    ? lastRow.current : null;
  // A skill being renamed is opened under its new name before the list has it.
  const renamingTo = useRef<string | null>(null);
  const openedNow = useRef(opened);
  openedNow.current = opened;
  useEffect(() => {
    if (opened?.kind === "skill" && !openRow && !gone && settled && renamingTo.current !== opened.key) setOpened(null);
  }, [opened, openRow, gone, settled]);

  const rowButtons = useRef(new Map<string, HTMLButtonElement>());
  const newButton = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const lastOpened = useRef<string | null>(null);
  const open = (row: SkillRow) => { lastOpened.current = row.key; setOpened({ kind: "skill", owner, key: row.key }); };
  const openNew = () => { lastOpened.current = null; setOpened({ kind: "new", owner }); };
  const close = useCallback(() => setOpened(null), []);
  const returnFocus = useCallback(() => lastOpened.current === null ? newButton.current : rowButtons.current.get(lastOpened.current) ?? null, []);

  // ── Writes ──
  const [busy, setBusy] = useState(false);
  const mutating = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const ownerNow = useRef(owner);
  ownerNow.current = owner;
  const run = async <T,>(work: () => Promise<T>, failure: string): Promise<T | null> => {
    if (mutating.current) return null;
    mutating.current = true;
    setBusy(true);
    try { return await work(); }
    catch (error) {
      if (mounted.current) toast.error(error instanceof Error && error.message ? error.message : failure);
      return null;
    } finally {
      mutating.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  /** Re-reads your library (or the repository's) and returns its inventory,
   * or throws when the connection or view changed underneath. */
  const reread = async (expectedOwner: string, layer: "mine" | "repo" = "mine") => {
    const target = layer === "repo" ? repoKey : key;
    if (!target) throw new Error("Connect to the local engine to change skills.");
    const inventory = await resource.cache.load(target, () => resource.fetch(target), { force: true });
    if (ownerNow.current !== expectedOwner) throw new Error("The connection changed. Reopen this skill.");
    return inventory;
  };
  const save = (input: ZerosSkillInput, expectedRevision: string | null) => run(async () => {
    const startedFor = owner;
    if (!bridge || !isLocal) throw new Error("Connect to the local engine to save skills.");
    let saved: ExtensionEntry;
    try {
      saved = await workspaceOp(bridge, "skills.saveZeros", { ...input, expectedRevision }) as ExtensionEntry;
    } catch (error) {
      // The file changed on disk before the list knew: re-read it, and the
      // drawer says so with Reload, keeping the edit (Cust-Skills-States #3).
      if (expectedRevision === null || !(error instanceof Error) || !/changed/.test(error.message)) throw error;
      await reread(startedFor).catch(() => undefined);
      return null;
    }
    await reread(startedFor).catch(() => undefined);
    return saved;
  }, "Couldn’t save this skill.");
  /** Renames your skill and keeps its drawer open under the new name; Undo
   * renames it back (Cust-Skills-Drawer #1). */
  const renameSkill = async (from: string, to: string, revision: string | undefined, offerUndo: boolean): Promise<{ error: string } | null> => {
    if (mutating.current) return null;
    if (!bridge || !isLocal) return { error: "Connect to the local engine to rename skills." };
    if (!revision) return { error: "Reload this skill before renaming it." };
    const startedFor = owner;
    mutating.current = true;
    setBusy(true);
    let renamed: ExtensionEntry;
    try {
      // Only your own skills rename; they live in your library in every view.
      renamed = await workspaceOp(bridge, "skills.renameZeros", { name: from, newName: to, expectedRevision: revision }) as ExtensionEntry;
      if (mounted.current && ownerNow.current === startedFor && openedNow.current?.kind === "skill" && openedNow.current.key === mineKey(from)) {
        renamingTo.current = mineKey(renamed.id);
        lastOpened.current = mineKey(renamed.id);
        setOpened({ kind: "skill", owner: startedFor, key: mineKey(renamed.id) });
      }
      await reread(startedFor).catch(() => undefined);
    } catch (error) {
      return { error: error instanceof Error && error.message ? error.message : "Couldn’t rename this skill." };
    } finally {
      renamingTo.current = null;
      mutating.current = false;
      if (mounted.current) setBusy(false);
    }
    if (offerUndo)
      toast(`Renamed to ${renamed.id}`, {
        duration: UNDO_TOAST_MS,
        action: {
          label: "Undo",
          onClick: () => {
            if (ownerNow.current !== startedFor) { toast.error("The connection changed. Rename it again from its drawer."); return; }
            void renameSkill(renamed.id, from, renamed.revision, false).then((failed) => {
              if (failed) toast.error(failed.error);
              else toast.success(`Renamed back to ${from}`);
            });
          },
        },
      });
    return null;
  };
  const remove = (entry: ExtensionEntry) => run(async () => {
    const startedFor = owner;
    if (!bridge || !isLocal || !entry.revision) throw new Error("Reload this skill before removing it.");
    await workspaceOp(bridge, "skills.removeZeros", { name: entry.id, expectedRevision: entry.revision });
    await reread(startedFor).catch(() => undefined);
    if (mounted.current) {
      // The row is gone; focus returns to New skill.
      lastOpened.current = null;
      setOpened(null);
    }
    // Undo writes the same skill back (Cust-Skills-Drawer #3); one that
    // couldn't be read has nothing well-formed to write.
    const restore: ZerosSkillInput | null = entry.status !== "invalid" && entry.description.trim()
      ? { name: entry.id, description: entry.description, body: entry.body ?? "" } : null;
    if (!restore) { toast.success(`${entry.name} removed`); return true; }
    toast(`${entry.name} removed`, {
      duration: UNDO_TOAST_MS,
      action: {
        label: "Undo",
        onClick: () => {
          if (ownerNow.current !== startedFor) { toast.error("The connection changed. Add it again from New skill."); return; }
          void save(restore, null).then((back) => { if (back) toast.success(`${back.name} restored`); });
        },
      },
    });
    return true;
  }, "Couldn’t remove this skill.").then((done) => done === true);
  // The Use switch (Set-Prop-customize-skills): agents get a skill only while it's on.
  const [switching, setSwitching] = useState<{ key: string; on: boolean } | null>(null);
  // Yours by name, a repository's skill in its library, a built-in by its name (D13).
  const setEnabled = (row: SkillRow, enabled: boolean) => {
    setSwitching({ key: row.key, on: enabled });
    void run(async () => {
      const startedFor = owner;
      if (!bridge || !isLocal) throw new Error("Connect to the local engine to change skills.");
      if (row.group === "repo" && !repoRoot) throw new Error("Open this repository’s view to change its skills.");
      await workspaceOp(bridge, "skills.setZerosEnabled", row.group === "builtin" ? { name: row.entry.name, enabled, builtin: true }
        : row.group === "repo" ? { name: row.entry.id, enabled, repoRoot } : { name: row.entry.id, enabled });
      await reread(startedFor, row.group === "repo" ? "repo" : "mine").catch(() => undefined);
    }, "Couldn’t change this skill.").finally(() => { if (mounted.current) setSwitching(null); });
  };
  /** Used in (Cust-Skills-Drawer #1): these repositories only, or null for all. */
  const setUsedIn = (name: string, repoRoots: string[] | null) => run(async () => {
    const startedFor = owner;
    if (!bridge || !isLocal) throw new Error("Connect to the local engine to change skills.");
    await workspaceOp(bridge, "skills.setZerosUsedIn", { name, repoRoots });
    await reread(startedFor).catch(() => undefined);
    return true;
  }, "Couldn’t change where this skill is used.");
  const isOn = (row: SkillRow) => switching?.key === row.key ? switching.on : row.entry.status !== "disabled";
  const skillSwitch = (row: SkillRow) => (
    <Switch aria-label={`Use ${row.entry.name}`} checked={isOn(row)} disabled={busy || offline} onCheckedChange={(on) => setEnabled(row, on)} />
  );

  const reload = async (row: SkillRow): Promise<ExtensionEntry | null | undefined> => {
    try {
      const inventory = await reread(owner);
      return inventory.entries.find((entry) => entry.id === row.entry.id && !entry.readOnly) ?? null;
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : "Couldn’t reload this skill.");
      return undefined;
    }
  };
  /** Creates a skill and opens it; one switched off in New skill is created
   * off, and one for some repositories keeps to them (Cust-Skills-Drawer #2). */
  const create = async (input: ZerosSkillInput, enabled = true, usedIn: string[] | null = null) => {
    const saved = await save(input, null);
    if (saved && !enabled) {
      const startedFor = owner;
      await run(async () => {
        if (!bridge || !isLocal) throw new Error("Connect to the local engine to change skills.");
        await workspaceOp(bridge, "skills.setZerosEnabled", { name: saved.id, enabled: false });
        await reread(startedFor).catch(() => undefined);
      }, `Created ${saved.id}, but couldn’t turn it off.`);
    }
    if (saved && usedIn?.length) {
      const startedFor = owner;
      await run(async () => {
        if (!bridge || !isLocal) throw new Error("Connect to the local engine to change skills.");
        await workspaceOp(bridge, "skills.setZerosUsedIn", { name: saved.id, repoRoots: usedIn });
        await reread(startedFor).catch(() => undefined);
      }, `Created ${saved.id}, but couldn’t keep it to those repositories.`);
    }
    if (saved && mounted.current) {
      lastOpened.current = mineKey(saved.id);
      setOpened({ kind: "skill", owner: ownerNow.current, key: mineKey(saved.id) });
    }
    return saved;
  };
  const copy = async (row: SkillRow) => {
    const taken = new Set([...lists.mine, ...lists.attention].map((mine) => mine.entry.id));
    const result = copyInput(row, taken);
    if ("error" in result) { toast.error(result.error); return; }
    const saved = await create(result.input);
    if (saved) toast.success(`Copied to ${saved.id}`);
  };
  // Reveals a SKILL.md on this computer; only the native app has Finder.
  const showFile = canOpenPathLocally("/")
    ? (entry: ExtensionEntry) => { void revealInFinder(entry.sourcePath).catch(() => toast.error("Couldn’t show this file in Finder.")); }
    : undefined;
  // Opens a SKILL.md in its default app (Open, Open file); only the native app can.
  const openFile = canOpenPathLocally("/")
    ? (entry: ExtensionEntry) => {
      const file = entry.sourcePath.replace(/\\/g, "/");
      const cut = file.lastIndexOf("/");
      void openWorkspaceFile(file.slice(0, cut) || "/", file.slice(cut + 1)).catch(() => toast.error("Couldn’t open this file."));
    }
    : undefined;

  // ── The list (Set-Prop-customize-skills, Cust-Skills-States) ──
  const renderRow = (row: SkillRow, trailing?: ReactNode, dimmed = false) => {
    const selected = (openRow ?? gone)?.key === row.key;
    return (
      <div key={row.key} className="flex items-center gap-4">
        <ListRow
          ref={(node) => { if (node) rowButtons.current.set(row.key, node); else rowButtons.current.delete(row.key); }}
          variant="settings"
          className={CUSTOMIZE_ROW}
          selected={selected}
          aria-haspopup="dialog"
          aria-expanded={selected}
          data-skill-row=""
          data-customize-row=""
          data-zeros-arrow-navigation=""
          onClick={() => open(row)}
          onKeyDown={(event) => {
            if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
            if (moveFocus(listRef.current, event.currentTarget, event.key)) event.preventDefault();
          }}
        >
          <span aria-hidden="true" className={cn("bg-selected-bg text-fg2 flex size-7 shrink-0 items-center justify-center rounded-md", dimmed && "opacity-50")}><Book className="size-3.5" /></span>
          <span className="flex min-w-0 flex-1 flex-col gap-px">
            <span data-skill-name="" className={cn("truncate text-xs leading-4.5", dimmed ? CUSTOMIZE_ROW_QUIET_TEXT : "text-fg1")}>{row.entry.name}</span>
            <span className={cn("truncate text-3xxs leading-4", row.attention ? "text-yellow-text" : CUSTOMIZE_ROW_QUIET_TEXT)}>{skillRowLine(row)}</span>
          </span>
        </ListRow>
        {trailing}
      </div>
    );
  };
  // Where a skill is used, on its row (Set-Prop-customize-skills).
  const where = (row: SkillRow) => <span className="text-fg3 max-w-40 shrink-0 truncate text-3xxs leading-4" data-skill-where="">{skillWhere(row, repositories)}</span>;
  const mineMark = (row: SkillRow) => <span className="flex shrink-0 items-center gap-3">{where(row)}{skillSwitch(row)}</span>;
  // Read-only rows: where they come from, then a lock, or Open for a
  // repository's skill (Set-Prop-customize-skills, Cust-Skills-More #2).
  const readOnlyMark = (row: SkillRow) => (
    <span className="flex shrink-0 items-center gap-2">
      {where(row)}
      {row.group === "repo" && openFile
        ? <Button variant="secondary" size="compact" aria-label={`Open ${row.entry.name}`} onClick={() => openFile(row.entry)}>Open</Button>
        : <Lock aria-label="Read-only" className="text-fg3 size-3.5" />}
    </span>
  );
  // One action for a skill agents skip: Fix opens it (Cust-Skills-More #3).
  const fixAction = (row: SkillRow) => (
    <Button variant="secondary" size="compact" className="shrink-0" aria-label={`Fix ${row.entry.name}`} onClick={() => open(row)}>Fix</Button>
  );

  const loading = read.loading && !read.data;
  const offline = !connected || !isLocal;
  const empty = !loading && !offline && !!read.data && lists.mine.length === 0 && lists.attention.length === 0;
  const newSkill = (inline: boolean) => (
    // Offline keeps New skill: the draft waits for the engine (Cust-Skills-States #2).
    <Button ref={newButton} variant={inline ? "secondary" : "primary"} size={inline ? "compact" : "standard"} className="shrink-0" disabled={busy} onClick={openNew}>
      <Plus aria-hidden="true" />New skill
    </Button>
  );
  const list = (
    <section aria-label="Skills" className="flex flex-col gap-6" ref={listRef}>
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h2 className="text-fg1 m-0 text-base leading-6 font-medium">Skills on this computer</h2>
          <p className="text-fg3 m-0 truncate text-xs leading-4.5">
            {`Agents use these in new chats here. Cloud chats${organizationName ? ` and ${organizationName} skills` : ""} come later.`}
          </p>
        </div>
        {/* An empty library offers New skill in its card instead (Cust-Skills-States #1). */}
        {empty ? null : newSkill(false)}
      </div>
      {lists.attention.length > 0 ? (
        <ListSection title="Needs attention" heading={<AttentionDot />}>
          {lists.attention.map((row) => renderRow(row, fixAction(row)))}
        </ListSection>
      ) : null}
      <ListSection title="Yours" aria-label="Your skills" aria-busy={loading || undefined}>
        {offline ? (
          // Inside the section, with Retry (Cust-Skills-States #2).
          <MessageRow tone="warning" flush actions={<Button variant="secondary" size="compact" onClick={read.refresh}><RefreshCw aria-hidden="true" />Retry</Button>}>
            Can’t reach the engine on this computer
          </MessageRow>
        ) : null}
        {read.error && !read.data && !offline ? (
          <MessageRow tone="error" role="alert" flush actions={<Button variant="ghost" size="compact" onClick={read.refresh}>Retry</Button>}>
            Couldn’t load skills.
          </MessageRow>
        ) : loading && !offline ? ["42%", "30%"].map((width) => (
          <div key={width} aria-hidden className="flex h-12 items-center"><SkeletonLine style={{ width }} /></div>
        )) : empty ? (
          <div className="flex min-h-12 items-center justify-between gap-4" data-customize-empty="">
            <p className="text-fg3 m-0 text-xs leading-4.5">No skills yet. A skill teaches agents a repeatable task.</p>
            {newSkill(true)}
          </div>
        ) : lists.mine.length === 0 && lists.attention.length > 0 ? (
          <p className="text-fg3 m-0 flex min-h-12 items-center text-xs leading-4.5" data-customize-empty="">Nothing else here.</p>
        ) : lists.mine.map((row) => renderRow(row, mineMark(row), offline))}
      </ListSection>
      {lists.other.length ? (
        <ListSection title="Also on this computer" meta="Read-only">{lists.other.map((row) => renderRow(row, readOnlyMark(row)))}</ListSection>
      ) : null}
      {lists.builtIn.length ? (
        <ListSection title="Built into Zeros" meta="Read-only">{lists.builtIn.map((row) => renderRow(row, readOnlyMark(row)))}</ListSection>
      ) : null}
    </section>
  );

  // ── The drawer ──
  const drawerActions = (row: SkillRow | null) => ({
    onSave: (input: ZerosSkillInput, expectedRevision: string | null, enabled?: boolean, usedIn?: string[] | null) =>
      row ? save(input, expectedRevision) : create(input, enabled, usedIn ?? null),
    onReload: () => row ? reload(row) : Promise.resolve(undefined),
    onRemove: remove,
    onCancel: close,
    ...(showFile ? { onShowFile: showFile } : {}),
    ...(openFile ? { onOpenFile: openFile } : {}),
    ...(row && row.group === "mine" && !row.invalid
      ? { onRename: (entry: ExtensionEntry, newName: string) => renameSkill(entry.id, newName, entry.revision, true) } : {}),
    ...(row && !row.invalid ? { use: { on: isOn(row), onChange: (on: boolean) => setEnabled(row, on) } } : {}),
    usedIn: { repositories, ...(row ? { onChange: (next: string[] | null) => { void setUsedIn(row.entry.id, next); } } : {}) },
  });
  let drawer: ReactNode = null;
  if (opened?.kind === "new" && opened.owner === owner)
    drawer = <SkillDrawerContent key={`new:${owner}`} row={null} busy={busy} actions={drawerActions(null)} />;
  else if (openRow && openRow.readOnly) {
    const blocked = openRow.group === "other" ? copyInput(openRow, new Set()) : null;
    // Zeros honours the Use switch of its built-ins and of a repository's
    // skills; other tools load their own skills (D13).
    const switchable = (openRow.group === "builtin" || openRow.group === "repo") && !openRow.invalid;
    drawer = <ReadOnlySkillDrawerContent key={openRow.key} row={openRow} busy={busy || offline}
      copyBlocked={blocked && "error" in blocked ? blocked.error : null}
      {...(switchable ? { use: { on: isOn(openRow), onChange: (on: boolean) => setEnabled(openRow, on) } } : {})}
      {...(openRow.group === "repo" && openFile ? { onOpen: () => openFile(openRow.entry) } : {})}
      {...(openRow.group === "other" ? { onCopy: () => { void copy(openRow); } } : {})} />;
  } else if (openRow)
    drawer = <SkillDrawerContent key={openRow.key} row={openRow} busy={busy} actions={drawerActions(openRow)} />;
  else if (gone)
    drawer = <SkillDrawerContent key={gone.key} row={gone} gone busy={busy} actions={drawerActions(gone)} />;

  return { list, drawer, close, returnFocus };
}
