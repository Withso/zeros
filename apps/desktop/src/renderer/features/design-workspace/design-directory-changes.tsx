// PURPOSE: A new Design folder, another name for one, hiding one and showing it
// again: the last lines of the folder menu, their commands in ⌘K, and the field
// that stands in the folder's place while it gets a name.

import { useLayoutEffect, useRef, useState } from "react";
import type { DesignDirectoryChange, DesignDirectoryRefusal } from "@zeros/design-runtime/directories";

import type { Workspace } from "../../platform/git";
import { getActiveBridge } from "../../platform/bridge/active-bridge";
import { bridgeDesignChangeDirectory, bridgeDesignListDirectories, supportsDesignDirectoryChanges, type DesignDirectoryListingWire } from "../../platform/bridge/design-bridge";
import { captureDeferredFocus } from "../../shared/ui/deferred-focus";
import {
  DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, toast,
} from "../../shared/ui/primitives";
import { triggerGitRefresh } from "../../shell/use-git-refresh-key";
import { designDirectoryTargetFromListing, designDirectoryTargetKeyForWorkspace } from "../../state/design-directory-target";
import { designDirectoryListingCache, designDirectoryTargetCache, invalidateDesignDirectoryTargetReadCache } from "../../state/read-caches";
import { reportDesignDirectoryFailure } from "./design-directory-failure";
import { DesignNameField } from "./design-name-field";
import { useOfferedDesignCommands } from "./state/design-offered-commands";
import { invalidateDesignWorkspaceSnapshot, waitForPendingDesignEdits } from "./state/design-workspace-cache";

const REFUSED: Record<DesignDirectoryRefusal, string> = {
  name: "A folder can’t have this name.",
  ignored: "Git ignores this name. Choose another one.",
  taken: "There is something with this name already.",
  gone: "The folder isn’t there any more.",
  last: "It is the only one.",
  busy: "An agent works here. Try again when it is done.",
};

const lastPart = (directory: string) => directory.slice(directory.lastIndexOf("/") + 1);
const beside = (directory: string, name: string) => directory.slice(0, directory.lastIndexOf("/") + 1) + name;

/** "North One - Design 2", or the next number that is free. */
export function newDesignDirectoryName(active: string, taken: readonly string[]): string {
  const names = new Set(taken.map((directory) => directory.toLowerCase()));
  const stem = lastPart(active).replace(/ \d+$/, "");
  let number = 2;
  while (names.has(beside(active, `${stem} ${number}`).toLowerCase())) number++;
  return `${stem} ${number}`;
}

export function useDesignDirectoryChanges({ workspace, active, name, listing, open }: {
  workspace: Pick<Workspace, "id" | "path">;
  active: boolean;
  name: string;
  listing: DesignDirectoryListingWire | undefined;
  /** Opens a folder of the list. */
  open: (directory: string, id?: string) => Promise<unknown>;
}) {
  const [naming, setNaming] = useState<{ kind: "create" | "rename"; proposed: string; draft: string } | null>(null);
  const [pending, setPending] = useState(false);
  const running = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const giveBack = useRef<(() => boolean) | null>(null);
  const typeOn = useRef(false);
  const mounted = useRef(true);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useLayoutEffect(() => setNaming(null), [workspace.id, name, active]);
  useLayoutEffect(() => {
    if (pending || !active) return;
    if (naming) {
      if (!typeOn.current) return;
      typeOn.current = false;
      inputRef.current?.focus();
      inputRef.current?.select();
      return;
    }
    const may = giveBack.current;
    giveBack.current = null;
    if (may?.()) triggerRef.current?.focus();
  }, [naming, pending, active]);

  const bridge = active ? getActiveBridge() : null;
  const on = !!bridge && supportsDesignDirectoryChanges(bridge, workspace.id);

  /** Whether the folder is as asked now. A refusal is told, and nothing changed. */
  const change = async (asked: DesignDirectoryChange): Promise<string | null> => {
    const engine = getActiveBridge();
    if (!engine || running.current) return null;
    running.current = true;
    setPending(true);
    try {
      await waitForPendingDesignEdits(workspace.id);
      const { listing: now, refused, directory } = await bridgeDesignChangeDirectory(engine, workspace.id, asked);
      if (refused) {
        designDirectoryListingCache.setData(workspace.id, now);
        toast.error(`Couldn’t ${asked.kind === "restore" ? "show" : asked.kind} the Design folder`, { description: REFUSED[refused] });
        return null;
      }
      invalidateDesignWorkspaceSnapshot(workspace.id);
      invalidateDesignDirectoryTargetReadCache();
      designDirectoryListingCache.setData(workspace.id, now);
      designDirectoryTargetCache.setData(designDirectoryTargetKeyForWorkspace(workspace.id), designDirectoryTargetFromListing(now));
      triggerGitRefresh(workspace.path);
      return directory ?? asked.directory;
    } catch (error) {
      reportDesignDirectoryFailure(workspace.id, asked.kind, error);
      return null;
    } finally {
      running.current = false;
      if (mounted.current) setPending(false);
    }
  };
  const showAgain = async (directory: string) => {
    const back = await change({ kind: "restore", directory });
    if (back) await open(back, designDirectoryListingCache.peekSnapshot(workspace.id).data?.directoryIds?.[back]);
  };
  const hide = async () => {
    if (!await change({ kind: "hide", directory: name })) return;
    toast.info(`“${lastPart(name)}” is hidden`, { description: "All its files stay.", action: { label: "Undo", onClick: () => void showAgain(name) } });
  };

  const rename = () => setNaming({ kind: "rename", proposed: lastPart(name), draft: lastPart(name) });
  const create = async () => {
    // From ⌘K the list may not have been read yet.
    const known = listing ?? await designDirectoryListingCache.load(workspace.id, () => bridgeDesignListDirectories(getActiveBridge()!, workspace.id)).catch(() => null);
    if (!mounted.current) return;
    const proposed = newDesignDirectoryName(name, known ? [...known.directories, ...(known.hidden ?? [])] : [name]);
    setNaming({ kind: "create", proposed, draft: proposed });
  };
  const returnFocus = () => {
    giveBack.current = captureDeferredFocus(inputRef.current?.closest<HTMLElement>("[data-design-directory-header]") ?? null);
  };
  const cancel = () => {
    returnFocus();
    setNaming(null);
  };
  const submit = async (left: boolean) => {
    if (!naming || running.current) return;
    const { kind, proposed } = naming, title = naming.draft.trim();
    // Before the save: the folder's new name takes the field away.
    if (!left) returnFocus();
    if (!title || (title === proposed && (left || kind === "rename"))) return setNaming(null);
    const done = await change(kind === "rename" ? { kind, directory: name, name: title } : { kind, directory: beside(name, title) });
    if (!mounted.current) return;
    // Left behind, the field would stand there without the focus, and Escape couldn't close it.
    if (done || left) return setNaming(null);
    // It waits for another name.
    giveBack.current = null;
    typeOn.current = true;
    setNaming({ ...naming, draft: title });
  };

  useOfferedDesignCommands(active && on, () => pending ? [] : [
    { id: "folder-new", label: "New Design folder", keywords: ["add", "create", "directory"], run: () => void create() },
    { id: "folder-rename", label: "Rename Design folder", keywords: ["name", "title", "directory"], run: rename },
    ...(listing && listing.directories.length < 2 ? [] : [{ id: "folder-hide", label: "Hide Design folder", keywords: ["remove", "delete", "directory"], run: () => void hide() }]),
  ]);

  return {
    pending,
    triggerRef,
    field: naming && (
      <DesignNameField label={naming.kind === "create" ? "Name of the new Design folder" : "Design folder name"}
        draft={naming.draft} onDraft={(draft) => setNaming({ ...naming, draft })} pending={pending} inputRef={inputRef}
        onSubmit={() => void submit(false)} onLeave={() => void submit(true)} onCancel={cancel} />
    ),
    lines: on && (
      <>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={pending} onSelect={() => void create()}>New folder…</DropdownMenuItem>
        <DropdownMenuItem disabled={pending} onSelect={rename}>Rename folder…</DropdownMenuItem>
        <DropdownMenuItem disabled={pending || !listing || listing.directories.length < 2} onSelect={() => void hide()}>Hide folder</DropdownMenuItem>
        {!!listing?.hidden?.length && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger disabled={pending}>Hidden folders</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-w-sm">
              {listing.hidden.map((directory) => (
                <DropdownMenuItem key={directory} onSelect={() => void showAgain(directory)}>
                  <span className="truncate">{directory}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
      </>
    ),
  };
}
