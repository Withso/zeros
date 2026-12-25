// Development-only stand-in for the engine's Design folders (`?folders`): the
// list, the four changes to it and the switch to another one.
import type { DesignDirectoryChange, DesignDirectoryListing, DesignDirectoryRefusal } from "@zeros/design-runtime/directories";

import type { DesignWorkspaceSnapshotWire } from "../platform/git";

export function createDesignDirectoriesHarness(first: string) {
  const ids: Record<string, string> = { [first]: "design_harness", "Old site - Design": "design_old", "Playground": "design_playground" };
  let directories = [first, "Playground"], hidden = ["Old site - Design"], active = first;
  let refuse: DesignDirectoryRefusal | null = null, created = 0, delay = 0;
  const changes: DesignDirectoryChange[] = [];
  Object.assign(window, { __zerosHarnessDirectories: {
    changes, state: () => ({ directories, hidden, active }), refuse: (reason: DesignDirectoryRefusal | null) => { refuse = reason; },
    answerAfter: (milliseconds: number) => { delay = milliseconds; },
  } });
  const listing = (): DesignDirectoryListing => ({
    directories, hidden, directoryIds: { ...ids }, pointer: active, active, target: { directory: active, exists: true },
  });
  const change = (asked: DesignDirectoryChange): { directory: string } | { refused: DesignDirectoryRefusal } => {
    const { kind, directory } = asked, there = (kind === "restore" ? hidden : directories).includes(directory);
    if (refuse) return { refused: refuse };
    if (kind === "create") {
      if (ids[directory]) return { refused: "taken" };
      ids[directory] = `design_new_${++created}`;
      directories = [...directories, directory].sort();
      active = directory;
      return { directory };
    }
    if (!there) return { refused: "gone" };
    if (kind === "rename") {
      const next = directory.slice(0, directory.lastIndexOf("/") + 1) + asked.name;
      if (/^\.|[/\\]/.test(asked.name)) return { refused: "name" };
      if (ids[next]) return { refused: "taken" };
      ids[next] = ids[directory]!;
      delete ids[directory];
      directories = directories.map((name) => name === directory ? next : name).sort();
      if (active === directory) active = next;
      return { directory: next };
    }
    if (kind === "hide") {
      if (directories.length === 1) return { refused: "last" };
      directories = directories.filter((name) => name !== directory);
      hidden = [...hidden, directory].sort();
      if (active === directory) active = directories[0]!;
    } else {
      hidden = hidden.filter((name) => name !== directory);
      directories = [...directories, directory].sort();
    }
    return { directory };
  };
  return {
    /** What the engine would answer, else undefined. */
    request(op: string | undefined, params: Record<string, unknown> | undefined): unknown {
      if (op === "design.listDirectories") return listing();
      if (op === "design.directory.change") {
        const asked = params!.change as DesignDirectoryChange;
        changes.push(asked);
        const answer = () => ({ ...change(asked), listing: listing() });
        return delay ? new Promise((resolve) => setTimeout(() => resolve(answer()), delay)) : answer();
      }
      const id = op === "settings.write" ? (params?.patch as { design?: { directory_id?: string } } | undefined)?.design?.directory_id : undefined;
      if (!id) return undefined;
      active = directories.find((name) => ids[name] === id) ?? active;
      return {};
    },
    /** The open folder's frames: only the first one has some, under any name. */
    snapshot: (base: DesignWorkspaceSnapshotWire): DesignWorkspaceSnapshotWire => ({
      ...base, directory: active, directoryId: ids[active]!, ...(ids[active] === "design_harness" ? {} : { frames: [] }),
    }),
  };
}
