// Keep in sync with checkRunReason in apps/control-plane/src/cloud/github-api.ts, which deploys on its own and
// imports no workspace package.

/** Conclusions whose check-run output can say why the run failed or never started. */
const EXPLAINED_CONCLUSIONS = new Set(["failure", "cancelled", "timed_out", "startup_failure"]);
export const CHECK_REASON_MAX_LENGTH = 500;
/** Output summaries can be 64 KiB; only the start can reach the reason. */
const SCANNED_LENGTH = 8_000;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };
const codePoint = (value: number) => value > 0 && value <= 0x10ffff && (value < 0xd800 || value > 0xdfff) ? String.fromCodePoint(value) : "";

/** Markdown or HTML from a check run's output as one line of plain text. */
function plainText(value: string | null | undefined): string {
  if (!value) return "";
  // Entities decode first so decoded angle brackets go with the rest; no `<` or `>` survives, so no tag can.
  return value.slice(0, SCANNED_LENGTH)
    .replace(/&(?:#(\d{1,7})|#[xX]([0-9A-Fa-f]{1,6})|(amp|lt|gt|quot|apos|nbsp));/g,
      (_, decimal?: string, hex?: string, name?: string) =>
        decimal ? codePoint(Number(decimal)) : hex ? codePoint(parseInt(hex, 16)) : ENTITIES[name ?? ""] ?? "")
    .replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
    .replace(/<\/?[A-Za-z][^<>]*(?:>|$)/g, " ")
    .replace(/[<>]/g, "")
    .split("\n")
    .filter(line => !(/^[\s|:-]+$/.test(line) && line.includes("---")) && !/^\s*(?:[-*_]\s*){3,}$/.test(line)
      && !/^\s*```/.test(line) && !/^\s*\[[^\]]+\]:\s/.test(line))
    .map(line => line.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d{1,9}[.)]\s+)?/, ""))
    .join(" ")
    .replace(/!?\[([^\]]{0,300})\]\([^)]{0,2000}\)/g, "$1")
    .replace(/\[([^\]]{0,300})\]\[[^\]]{0,300}\]/g, "$1")
    .replace(/~~|`/g, "")
    .replace(/(^|\s)(\*\*?|__)(\S(?:.{0,300}?\S)?)\2(?=\s|$|[,;:!?)]|\.(?:\s|$))/g, "$1$3")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Why a check run failed, cancelled, timed out or failed to start, from its output title and summary as plain
 * text (title, then summary on its own line); undefined for any other run or one without output. */
export function checkRunReason(
  conclusion: string | null | undefined,
  output: { title?: string | null | undefined; summary?: string | null | undefined } | null | undefined,
): string | undefined {
  if (!EXPLAINED_CONCLUSIONS.has(conclusion ?? "")) return undefined;
  const title = plainText(output?.title), summary = plainText(output?.summary);
  return bounded([title, summary === title ? "" : summary].filter(Boolean).join("\n"));
}

function bounded(reason: string): string | undefined {
  if (!reason) return undefined;
  if (reason.length <= CHECK_REASON_MAX_LENGTH) return reason;
  const cut = reason.slice(0, CHECK_REASON_MAX_LENGTH - 1).replace(/[\uD800-\uDBFF]$/, ""), space = cut.lastIndexOf(" ");
  return `${(space > CHECK_REASON_MAX_LENGTH - 60 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** How many annotations one read asks GitHub for: its first page. */
export const CHECK_ANNOTATIONS_PAGE = 50;
const ANNOTATION_LEVELS = ["failure", "warning", "notice"];

/** Why a check run failed, from its annotations (where GitHub Actions puts a job's failure): failures first, then
 * warnings and notices, each message once as plain text on its own line; undefined when none has text. */
export function checkRunAnnotationsReason(
  annotations: ReadonlyArray<{
    annotation_level?: string | null | undefined; title?: string | null | undefined; message?: string | null | undefined;
  }>,
): string | undefined {
  const rank = (level: string | null | undefined) => {
    const index = ANNOTATION_LEVELS.indexOf(level ?? "");
    return index < 0 ? ANNOTATION_LEVELS.length : index;
  };
  const lines = new Set<string>();
  for (const annotation of [...annotations].sort((a, b) => rank(a.annotation_level) - rank(b.annotation_level))) {
    const line = plainText(annotation.message) || plainText(annotation.title);
    if (line) lines.add(line);
  }
  return bounded([...lines].join("\n"));
}

/** Whether a run with this conclusion can carry a reason. */
export function checkRunExplained(conclusion: string | null | undefined): boolean {
  return EXPLAINED_CONCLUSIONS.has(conclusion ?? "");
}
