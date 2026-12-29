// The "Create from" tab chosen last, per placement. It opens the picker when
// no source is chosen; a chosen source still opens its own tab.
export const createSourceTabStorageKey = "zeros:create-source-tab:v1";

const TABS = {
  local: ["local", "remote", "prs", "issues"],
  cloud: ["branches", "prs", "issues"],
  computer: ["own", "branches", "prs", "issues"],
} as const;
export type CreateSourceTabs = { [P in keyof typeof TABS]: (typeof TABS)[P][number] };

function readAll(): Record<string, unknown> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(createSourceTabStorageKey) ?? "null");
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function rememberedCreateSourceTab<P extends keyof CreateSourceTabs>(placement: P): CreateSourceTabs[P] | null {
  const tab = readAll()[placement];
  return (TABS[placement] as readonly unknown[]).includes(tab) ? (tab as CreateSourceTabs[P]) : null;
}

export function rememberCreateSourceTab<P extends keyof CreateSourceTabs>(placement: P, tab: CreateSourceTabs[P]): void {
  if (!(TABS[placement] as readonly unknown[]).includes(tab)) return;
  try {
    localStorage.setItem(createSourceTabStorageKey, JSON.stringify({ ...readAll(), [placement]: tab }));
  } catch {
    // Unavailable storage only forgets the tab.
  }
}
