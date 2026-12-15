// ============================================
// MODULE: Design system files
// PURPOSE: Reads the design-system folder of a Design directory: README.md,
//          tokens.json (themes, then tokens with a value per theme and a
//          usage note) and one folder per component under components/. The
//          files are written by people and agents, so every field is checked
//          and every list is bounded before the view draws it.
// USED IN: useDesignSystem, DesignSystemView
// ============================================

export const DESIGN_SYSTEM_FOLDER = "design-system";

const MAX_SECTIONS = 24;
const MAX_TOKENS = 600;
const MAX_THEMES = 8;
const MAX_TYPE_STYLES = 80;
const MAX_COMPONENTS = 60;
const MAX_TEXT = 400;

export interface DesignSystemTheme {
  id: string;
  name: string;
}

export interface DesignSystemToken {
  name: string;
  /** One value per theme id, or `default` when the token has one value. */
  values: Readonly<Record<string, string>>;
  usage: string | null;
  /** A heading the table groups the token under: "Surfaces and text". */
  group: string | null;
}

export interface DesignSystemTokenSection {
  /** The key in tokens.json: color, spacing, radius, … */
  id: string;
  label: string;
  note: string | null;
  themes: readonly DesignSystemTheme[];
  tokens: readonly DesignSystemToken[];
  /** Colours draw swatches; every other scale draws its value. */
  kind: "color" | "value";
}

export interface DesignSystemTypeStyle {
  name: string;
  group: string;
  family: string | null;
  fontSize: string | null;
  fontWeight: string | null;
  lineHeight: string | null;
  usage: string | null;
  sample: string | null;
}

export interface DesignSystemTypography {
  families: Readonly<Record<string, string>>;
  styles: readonly DesignSystemTypeStyle[];
}

export interface DesignSystemComponentEntry {
  name: string;
  /** Where the component lives in the application, when the system says. */
  source: string | null;
  /** A short kind beside the name: "Actions", "Status". */
  kind: string | null;
}

export interface DesignSystemTokens {
  name: string | null;
  /** One line under the name on the Overview. */
  description: string | null;
  sections: readonly DesignSystemTokenSection[];
  typography: DesignSystemTypography | null;
  components: readonly DesignSystemComponentEntry[];
  /** Repository paths the system was set up from, as written. */
  sourcePaths: readonly string[];
}

const SECTION_LABELS: Readonly<Record<string, string>> = {
  color: "Colors",
  colors: "Colors",
  spacing: "Spacing",
  radius: "Corner radius",
  shadow: "Shadows",
  fontWeight: "Font weight",
  controlSize: "Control size",
  zIndex: "Z index",
  duration: "Duration",
};

/** Keys that are not token sections, including the view's own section ids. */
const RESERVED_KEYS = new Set(["name", "description", "version", "meta", "type", "typography", "$schema", "components", "overview", "assets", "files"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** One line of text from a file: trimmed, single-line and bounded. */
function text(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return null;
  const line = value.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();
  if (!line) return null;
  const points = Array.from(line);
  return points.length > MAX_TEXT ? `${points.slice(0, MAX_TEXT - 1).join("")}…` : line;
}

/** "controlSize" → "Control size" for a section the view has no name for. */
export function designSystemSectionLabel(id: string): string {
  if (Object.hasOwn(SECTION_LABELS, id)) return SECTION_LABELS[id];
  const words = id.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[-_]+/g, " ").trim().toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : id;
}

function readThemes(value: unknown): DesignSystemTheme[] {
  if (!Array.isArray(value)) return [];
  const themes: DesignSystemTheme[] = [];
  for (const entry of value) {
    if (themes.length >= MAX_THEMES) break;
    const id = isRecord(entry) ? text(entry.id) : text(entry);
    if (!id || themes.some((theme) => theme.id === id)) continue;
    themes.push({ id, name: (isRecord(entry) ? text(entry.name) : null) ?? id });
  }
  return themes;
}

function readValues(value: unknown): Record<string, string> | null {
  const single = text(value);
  if (single !== null) return { default: single };
  if (!isRecord(value)) return null;
  const values: Record<string, string> = {};
  for (const [theme, themed] of Object.entries(value).slice(0, MAX_THEMES)) {
    const line = text(themed);
    if (line !== null) values[theme] = line;
  }
  return Object.keys(values).length ? values : null;
}

function readSection(id: string, value: unknown, budget: { tokens: number }): DesignSystemTokenSection | null {
  const raw = Array.isArray(value) ? { tokens: value } : value;
  if (!isRecord(raw) || !Array.isArray(raw.tokens)) return null;
  const declared = readThemes(raw.themes);
  const tokens: DesignSystemToken[] = [];
  for (const entry of raw.tokens) {
    if (budget.tokens <= 0) break;
    if (!isRecord(entry)) continue;
    const name = text(entry.name);
    const values = readValues(entry.value);
    if (!name || !values || tokens.some((token) => token.name === name)) continue;
    tokens.push({ name, values, usage: text(entry.usage), group: text(entry.group) });
    budget.tokens -= 1;
  }
  // A scale with values per theme but no theme list still shows each theme.
  const themed = new Set(tokens.flatMap((token) => Object.keys(token.values)).filter((theme) => theme !== "default"));
  const themes = declared.length
    ? declared
    : [...themed].slice(0, MAX_THEMES).map((theme) => ({ id: theme, name: designSystemSectionLabel(theme) }));
  return {
    id,
    label: designSystemSectionLabel(id),
    note: text(raw.note),
    themes,
    tokens,
    kind: id === "color" || id === "colors" ? "color" : "value",
  };
}

function readTypography(value: unknown): DesignSystemTypography | null {
  if (!isRecord(value)) return null;
  const families: Record<string, string> = {};
  if (isRecord(value.families)) {
    for (const [name, family] of Object.entries(value.families).slice(0, 8)) {
      const line = text(family);
      if (line) families[name] = line;
    }
  }
  const styles: DesignSystemTypeStyle[] = [];
  const groups = Array.isArray(value.groups) ? value.groups : [];
  for (const group of groups) {
    if (!isRecord(group) || !Array.isArray(group.styles)) continue;
    const groupName = text(group.name) ?? "Styles";
    for (const style of group.styles) {
      if (styles.length >= MAX_TYPE_STYLES) break;
      if (!isRecord(style)) continue;
      const name = text(style.name);
      if (!name || styles.some((known) => known.group === groupName && known.name === name)) continue;
      styles.push({
        name,
        group: groupName,
        family: text(style.family) ?? text(group.family),
        fontSize: text(style.fontSize),
        fontWeight: text(style.fontWeight),
        lineHeight: text(style.lineHeight),
        usage: text(style.usage),
        sample: text(style.sample),
      });
    }
  }
  return styles.length || Object.keys(families).length ? { families, styles } : null;
}

function readComponents(meta: Record<string, unknown> | null, value: unknown): DesignSystemComponentEntry[] {
  const components: DesignSystemComponentEntry[] = [];
  const add = (name: string | null, source: string | null, kind: string | null) => {
    if (!name) return;
    // A component is a folder name: one path segment, no traversal.
    if (name === "." || name === ".." || /[\\/]/.test(name)) return;
    const index = components.findIndex((component) => component.name === name);
    if (index >= 0) {
      // The list and meta.components may each say part of it; the list wins.
      const known = components[index];
      components[index] = { name, source: known.source ?? source, kind: known.kind ?? kind };
      return;
    }
    if (components.length < MAX_COMPONENTS) components.push({ name, source, kind });
  };
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (isRecord(entry)) add(text(entry.name), text(entry.source), text(entry.kind));
      else add(text(entry), null, null);
    }
  }
  if (meta && isRecord(meta.components)) {
    // A component maps to its source path, or to { source, kind }.
    for (const [name, entry] of Object.entries(meta.components)) {
      if (isRecord(entry)) add(text(name), text(entry.source), text(entry.kind));
      else add(text(name), text(entry), null);
    }
  }
  return components;
}

function readSourcePaths(meta: Record<string, unknown> | null): string[] {
  if (!meta || !isRecord(meta.paths)) return [];
  const paths: string[] = [];
  for (const list of Object.values(meta.paths)) {
    if (!Array.isArray(list)) continue;
    for (const path of list) {
      const line = text(path);
      if (line && paths.length < 40 && !paths.includes(line)) paths.push(line);
    }
  }
  return paths;
}

/** tokens.json as the view draws it, or null when it is not a design system. */
export function parseDesignSystemTokens(source: string): DesignSystemTokens | null {
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const meta = isRecord(raw.meta) ? raw.meta : null;
  const budget = { tokens: MAX_TOKENS };
  const sections: DesignSystemTokenSection[] = [];
  for (const [id, value] of Object.entries(raw)) {
    if (RESERVED_KEYS.has(id) || sections.length >= MAX_SECTIONS) continue;
    const section = readSection(id, value, budget);
    if (section && section.tokens.length) sections.push(section);
  }
  // Colours lead, as in the system's own list; other scales keep file order.
  sections.sort((a, b) => Number(b.kind === "color") - Number(a.kind === "color"));
  return {
    name: text(raw.name),
    description: text(raw.description) ?? text(meta?.description),
    sections,
    typography: readTypography(raw.type ?? raw.typography),
    components: readComponents(meta, raw.components),
    sourcePaths: readSourcePaths(meta),
  };
}

/** The folder's files, relative to the checkout. */
export function designSystemPaths(directory: string) {
  const root = `${directory.replace(/\/+$/, "")}/${DESIGN_SYSTEM_FOLDER}`;
  return {
    root,
    readme: `${root}/README.md`,
    tokens: `${root}/tokens.json`,
    /** Styles every component preview shares. */
    previewCss: `${root}/preview.css`,
    componentReadme: (name: string) => `${root}/components/${name}/README.md`,
    componentPreview: (name: string) => `${root}/components/${name}/preview.html`,
  };
}

/** A token value for one theme, or the theme it falls back to. */
export function designSystemTokenValue(
  token: DesignSystemToken,
  theme: string | null,
  themes: readonly DesignSystemTheme[],
): { value: string | null; inheritedFrom: string | null } {
  // Theme ids come from the file: only the token's own keys count.
  const own = (id: string) => (Object.hasOwn(token.values, id) ? token.values[id] : undefined);
  if (theme === null || !themes.length) return { value: own("default") ?? Object.values(token.values)[0] ?? null, inheritedFrom: null };
  const value = own(theme) ?? own("default");
  if (value !== undefined) return { value, inheritedFrom: null };
  const first = themes.find((candidate) => own(candidate.id) !== undefined);
  return first ? { value: own(first.id)!, inheritedFrom: first.name } : { value: null, inheritedFrom: null };
}
