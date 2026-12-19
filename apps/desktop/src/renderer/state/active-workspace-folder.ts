// The store supplies the reader so bridge imports cannot initialize navigation.
let readFolder: (() => string | null) | undefined;

let observeFolder: ((listener: () => void) => () => void) | undefined;

export function onActiveWorkspaceChange(listener: () => void): () => void {
  return observeFolder?.(listener) ?? (() => {});
}

export function bindActiveWorkspaceFolder(reader: () => string | null, observe?: typeof observeFolder): void {
  observeFolder = observe;
  readFolder = reader;
}

export function getActiveWorkspaceFolder(): string | null {
  return readFolder?.() ?? null;
}
