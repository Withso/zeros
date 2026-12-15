// `?designSystem`: the Design directory holds a design-system folder, read
// through the bridge's file.read. Without the flag the folder is missing.
// `?designSystemEmpty`: the folder is missing but writable, for setup.

const ROOT = "North One - Design/design-system";

const TOKENS = {
  name: "North One",
  description: "A quiet, neutral-first system, read from this repo.",
  version: 1,
  meta: { paths: { tokens: ["src/styles/tokens.css"] }, components: { Button: { source: "src/ui/button.tsx", kind: "Actions" }, Badge: "src/ui/badge.tsx" } },
  color: {
    themes: [{ id: "dark", name: "Dark" }, { id: "light", name: "Light" }],
    tokens: [
      { name: "bg1", value: { dark: "black", light: "white" }, usage: "App backdrop and every pane.", group: "Surfaces and text" },
      { name: "accent", value: { dark: "royalblue" }, usage: "Focus, checked controls and links.", group: "Accent" },
    ],
  },
  spacing: { note: "4px steps.", tokens: [{ name: "space-1", value: "4px", usage: "Gaps inside controls." }] },
  radius: { tokens: [{ name: "radius-md", value: "6px", usage: "Buttons and inputs." }] },
  type: {
    families: { sans: "system-ui, sans-serif" },
    groups: [{ name: "Chrome", family: "sans", styles: [{ name: "text-xs", fontSize: "13px", fontWeight: 450, usage: "Buttons and rows.", sample: "Create pull request" }] }],
  },
};

// Writes from the view land here, so a smoke can read back what was saved.
const FILES: Record<string, string> = {
  [`${ROOT}/tokens.json`]: `${JSON.stringify(TOKENS, null, 2)}\n`,
  [`${ROOT}/README.md`]: "North One is quiet and dense.\n\n## Principles\n\n- Tokens only.",
  [`${ROOT}/preview.css`]: ".n1-btn{font:13px system-ui;padding:4px 8px;border-radius:6px}",
  [`${ROOT}/components/Button/README.md`]: "# Button\n\nThe one button for every text action.\n\n## Sizes\n\nStandard 28, compact 24.",
  [`${ROOT}/assets/logo.svg`]:
    "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"64\" height=\"64\"><rect x=\"6\" y=\"6\" width=\"52\" height=\"52\" rx=\"14\" fill=\"gainsboro\"/><path d=\"M22 44V20l20 24V20\" fill=\"none\" stroke=\"black\" stroke-width=\"5\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/></svg>",
  // A picture the engine reads as an image, and a font it reads as binary.
  [`${ROOT}/assets/app-icon.png`]: `data:image/png;base64,${"iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAABkklEQVR4nO2bUZKCMBBER8uT4D3Ww+ix8DB4j92r6FcsxCSObDLdJNNflgVx+tEzQAkirr61W7PTz/n3XrqQErpdj1/7Ue/AajolLYy9ZqOtmRfR15yltEXjMeXSkExAK+ZF8l6iAFoyH5TypJoBLesNQItHPyjmbf9pg9a09OgtgC4ArSeAHuIfNPfqCUAXgJYDQBeAVhUA0zjINA41li6u4gCWxtlBHGouHsxP4yCny9+/1phr7Voxmc0A1iT4ELT8McYUmCeADQKkBZggwGYACwToEGSAYAKg5Hm7tMwSkIKAToFpCzBCoLkQQkEwB5CbBwgIkAQwQYC1AMuZAToDGIYifAiiIcAB5GQBgQIAch5QABDBQaABIIKBQAVAxB4CHQARWwiUACxFC8AqBc/n51ifD5hfC5SEEp4drPrPUAnVTgJtC1jJAaALQMsBhA9rXjbYquZePQHoAtB6AdBDGyw9viWgZQgxb94CsS9bTEHKUzIBLUHIeVGZZL1T/CTNQVTNgC2mQVtz96/OunrXA0ZRhHMeZT7aAAAAAElFTkSuQmCC"}`,
  [`${ROOT}/assets/Inter-Variable.woff2`]: "wOF2",
  [`${ROOT}/components/Button/preview.html`]: "<!-- @dsCard height=120 -->\n<!doctype html><button class=\"n1-btn\">Create pull request</button>",
};

if (new URLSearchParams(location.search).has("designSystemEmpty"))
  for (const key of Object.keys(FILES)) delete FILES[key];
if (new URLSearchParams(location.search).has("noAssets"))
  for (const key of Object.keys(FILES)) if (key.startsWith(`${ROOT}/assets/`)) delete FILES[key];

/** Whether the harness serves the folder: present, or empty and writable. */
export function harnessDesignSystemServed(): boolean {
  const params = new URLSearchParams(location.search);
  return params.has("designSystem") || params.has("designSystemEmpty");
}

// A smoke can fail a file's reads, or hold every read, to show the view's
// read states (DS-07).
const FAILURES = new Map<string, string>();
let held: { promise: Promise<void>; release: () => void } | null = null;

/** Waits while a smoke holds the folder's reads. */
export async function harnessDesignSystemReadGate(): Promise<void> {
  if (held) await held.promise;
}

export function harnessDesignSystemRead(path: unknown, present: boolean) {
  const rel = typeof path === "string" ? path : "";
  if (!rel.startsWith(`${ROOT}/`)) return undefined;
  const failure = FAILURES.get(rel);
  if (failure) return { kind: "error", path: rel, bytes: 0, error: failure };
  const content = present ? FILES[rel] : undefined;
  if (content === undefined) return { kind: "error", path: rel, bytes: 0, error: "file no longer exists on disk" };
  if (content.startsWith("data:image/")) return { kind: "image", path: rel, bytes: content.length, dataUrl: content };
  // The engine reads an SVG as an image: a base64 data URL, not text.
  if (rel.endsWith(".svg")) return { kind: "image", path: rel, bytes: content.length, dataUrl: `data:image/svg+xml;base64,${btoa(content)}` };
  if (rel.endsWith(".woff2")) return { kind: "binary", path: rel, bytes: 312 * 1024 };
  return { kind: "text", path: rel, bytes: content.length, content };
}

/** file.tree: the folder's files, as the repo would list them. */
export function harnessDesignSystemListing(): string[] {
  return Object.keys(FILES);
}

/** file.write for the design-system folder: refuses a stale expectedContent
 * like the engine does. */
export function harnessDesignSystemWrite(path: unknown, content: unknown, expectedContent: unknown, present: boolean) {
  const rel = typeof path === "string" ? path : "";
  if (!rel.startsWith(`${ROOT}/`) || !present || typeof content !== "string") return undefined;
  if (typeof expectedContent === "string" && FILES[rel] !== expectedContent)
    return { kind: "error", path: rel, bytes: 0, error: "The file changed on disk since it was read." };
  FILES[rel] = content;
  const writes = ((window as typeof window & { __zerosHarnessDesignSystemWrites?: string[] }).__zerosHarnessDesignSystemWrites ??= []);
  writes.push(rel);
  return { kind: "success", path: rel, bytes: content.length };
}

/** Changes a file as if someone else saved it, for the conflict check. */
export function harnessDesignSystemTouch(rel: string, content: string) {
  FILES[rel] = content;
}

(window as typeof window & { __zerosHarnessDesignSystemFiles?: unknown }).__zerosHarnessDesignSystemFiles = {
  read: (rel: string) => FILES[rel] ?? null,
  touch: harnessDesignSystemTouch,
  fail: (rel: string, message: string | null) => (message ? FAILURES.set(rel, message) : FAILURES.delete(rel)),
  hold: () => {
    if (held) return;
    let release = () => {};
    const promise = new Promise<void>((resolve) => (release = resolve));
    held = { promise, release };
  },
  release: () => {
    held?.release();
    held = null;
  },
};
