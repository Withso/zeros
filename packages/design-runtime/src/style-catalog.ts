import { designBuildInputPathError } from "./style-source-path";

export const MAX_DESIGN_STYLE_SOURCES = 16;

const SOURCE_ID = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;
const THEME_NAME = /^[a-z][a-z0-9_-]{0,63}$/;

export interface DesignStyleSourceDeclaration {
  id: string;
  title: string;
  kind: string;
  path: string;
  themes: Record<string, string>;
  /** A build source's command. Every checkout of the repository runs it while
   * Design is open, unless the person turned repository builds off or set up
   * their own command for this output. */
  command?: string;
  /** The command keeps running and rebuilds by itself. */
  watch?: boolean;
  /** Files or folders whose changes re-run a one-shot command. */
  inputs?: string[];
  timeoutSeconds?: number;
}

export interface DesignStyleSourceCatalog {
  declarations: DesignStyleSourceDeclaration[];
  /** Problems with the list itself; individual sources report their own. */
  errors: string[];
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Read the declared list without failing the canvas: a malformed entry is
 * kept so the theme editor can show why it does not apply. */
export function readDesignStyleSourceCatalog(canvas: object): DesignStyleSourceCatalog {
  const raw = (canvas as Record<string, unknown>).styles;
  if (raw === undefined) return { declarations: [], errors: [] };
  if (!Array.isArray(raw)) {
    return { declarations: [], errors: ["meta/canvas.json `styles` must be a list."] };
  }
  const errors: string[] = [];
  if (raw.length > MAX_DESIGN_STYLE_SOURCES) {
    errors.push(`Only the first ${MAX_DESIGN_STYLE_SOURCES} style sources are used.`);
  }
  const declarations: DesignStyleSourceDeclaration[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of raw.slice(0, MAX_DESIGN_STYLE_SOURCES).entries()) {
    const value = record(entry);
    const id = typeof value?.id === "string" ? value.id : "";
    if (!value || !SOURCE_ID.test(id)) {
      errors.push(`Style source ${index + 1} needs an id that starts with a letter (letters, digits, _ or -).`);
      continue;
    }
    if (seen.has(id)) {
      errors.push(`Style source id ${JSON.stringify(id)} is declared more than once.`);
      continue;
    }
    seen.add(id);
    const themes: Record<string, string> = {};
    for (const [theme, selector] of Object.entries(record(value.themes) ?? {})) {
      if (!THEME_NAME.test(theme) || typeof selector !== "string" || !selector.trim() || selector.length > 256) continue;
      if (selector.trim().startsWith("@") && !colorSchemeMapping(selector)) {
        errors.push(`Style source ${JSON.stringify(id)} theme ${JSON.stringify(theme)}: only @media (prefers-color-scheme: dark) or @media (prefers-color-scheme: light) can map a theme; use a selector otherwise.`);
        continue;
      }
      themes[theme] = selector.trim();
    }
    const command = typeof value.command === "string" ? value.command.trim() : "";
    const inputs = Array.isArray(value.inputs)
      ? value.inputs.filter((input): input is string => typeof input === "string" && designBuildInputPathError(input) === null).slice(0, 32)
      : [];
    const timeoutSeconds =
      typeof value.timeoutSeconds === "number" && Number.isInteger(value.timeoutSeconds) && value.timeoutSeconds >= 1 && value.timeoutSeconds <= 600
        ? value.timeoutSeconds
        : undefined;
    declarations.push({
      id,
      title:
        typeof value.title === "string" && value.title.trim()
          ? value.title.trim().slice(0, 120)
          : id,
      kind: typeof value.kind === "string" ? value.kind : "",
      path: typeof value.path === "string" ? value.path : "",
      themes,
      ...(command && command.length <= 4096 ? { command } : {}),
      ...(value.watch === true ? { watch: true } : {}),
      ...(inputs.length > 0 ? { inputs } : {}),
      ...(timeoutSeconds ? { timeoutSeconds } : {}),
    });
  }
  return { declarations, errors };
}

/** The sources a frame receives, in order. A frame's own `styles` list wins;
 * otherwise every declared source applies. */
export function frameStyleSourceIds(
  canvas: { frame_info: Readonly<Record<string, unknown>> },
  catalog: DesignStyleSourceCatalog,
  frameFile: string,
): string[] {
  const declared = catalog.declarations.map((declaration) => declaration.id);
  const chosen = (canvas.frame_info[frameFile] as Record<string, unknown> | undefined)?.styles;
  if (!Array.isArray(chosen)) return declared;
  const known = new Set(declared);
  return [...new Set(chosen.filter((id): id is string => typeof id === "string" && known.has(id)))];
}


/** The scheme a theme mapping such as `@media (prefers-color-scheme: dark)`
 * names, or null for a selector mapping. */
export function colorSchemeMapping(mapping: string): "dark" | "light" | null {
  const match = /^@media\s*\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)$/i.exec(mapping.trim());
  return match ? (match[1]!.toLowerCase() as "dark" | "light") : null;
}
