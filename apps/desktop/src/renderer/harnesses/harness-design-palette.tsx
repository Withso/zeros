import { useCallback, useEffect, useState } from "react";
import { readDesignPalette } from "../features/design-workspace/state/design-palette-source";
import { CommandPalette } from "../shell/command-palette";
import { designActionEntries, settingsPaletteEntries, type PaletteCategory, type PaletteEntry } from "../shell/command-palette-model";
import { onAppPaletteRequest } from "../shell/palette-requests";
import { useCommandPaletteHotkey } from "../shell/use-command-palette-hotkey";

const SETTINGS = settingsPaletteEntries({
  unified: false, organizationGeneral: false, local: true, organizationCloud: false, organizationMembers: false, organizationGithub: false,
  cloudEnabled: false, terminalAgentsEnabled: false, computerUseSectionActive: false, simulatorsActive: false, internalUser: false,
  localStorageSupported: false,
} as Parameters<typeof settingsPaletteEntries>[0]);

function OpenPalette({ close }: { close: () => void }) {
  const [design] = useState(readDesignPalette);
  const [entries] = useState<PaletteEntry[]>(() => [...designActionEntries(design.entries), ...SETTINGS]);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<PaletteCategory>(design.focused ? "design" : "all");
  return (
    <CommandPalette entries={entries} query={query} onQueryChange={setQuery} category={category} onCategoryChange={setCategory}
      workspaceFilter="active" onWorkspaceFilterChange={() => {}} onDismiss={close}
      onSelect={({ target }) => { if (target.type === "design") window.setTimeout(target.run); return true; }} />
  );
}

/** ⌘K over the Design tab, without the rest of the app around it. */
export function HarnessDesignPalette() {
  const [open, setOpen] = useState(false);
  useCommandPaletteHotkey(useCallback(() => setOpen((value) => !value), []));
  useEffect(() => onAppPaletteRequest(() => setOpen(true)), []);
  return open ? <OpenPalette close={() => setOpen(false)} /> : null;
}
