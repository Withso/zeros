export type MacSelection = "all" | string[];
export type MacProject = { id: string; name: string };
export type MacAccessView = { enabled: boolean; selection: MacSelection; projects: MacProject[] };
export type MacAccessAction = { action: "read" | "enable" | "disable" } | { action: "select"; selection: MacSelection };
