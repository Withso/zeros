import { isCloudReservedEnvironmentName } from "@zeros/protocol/cloud-v2-relay";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ASSIGNMENT = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

function unquote(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  if (value.length >= 2 && value.startsWith("\"") && value.endsWith("\""))
    return value.slice(1, -1).replace(/\\(["\\nrt])/g, (_, character: string) =>
      character === "n" ? "\n" : character === "r" ? "\r" : character === "t" ? "\t" : character);
  // As dotenv: an unquoted value ends at a comment that follows whitespace.
  return value.replace(/\s+#.*$/, "");
}

/** A pasted block of `NAME=value` lines (dotenv style: `export`, quotes,
 * comments and blank lines allowed) as variables, or null when any line is not
 * an assignment, so a multi-line value such as a key stays one value. */
export function parseEnvironmentLines(text: string): Record<string, string> | null {
  const variables: Record<string, string> = {};
  let assignments = 0;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = ASSIGNMENT.exec(trimmed);
    if (!match) return null;
    variables[match[1]!] = unquote(match[2]!);
    assignments++;
  }
  return assignments >= 2 ? variables : null;
}

export type LocalVariableNote = "cloud" | "localhost" | "reserved" | "too-large";
export interface LocalVariableSummary { name: string; tooLarge: boolean; pointsToThisMac: boolean }
export interface LocalVariableChoice { name: string; note: LocalVariableNote | null; selectable: boolean; checked: boolean }

/** Local variable names to offer for the cloud, with why some start unticked.
 * Main describes each value; the renderer never receives one. */
export function localVariableChoices(local: readonly LocalVariableSummary[], cloudNames: ReadonlySet<string>): LocalVariableChoice[] {
  return local.filter(variable => NAME.test(variable.name)).sort((a, b) => a.name.localeCompare(b.name)).map(variable => {
    const note: LocalVariableNote | null = isCloudReservedEnvironmentName(variable.name) ? "reserved"
      : variable.tooLarge ? "too-large"
      : cloudNames.has(variable.name) ? "cloud"
      : variable.pointsToThisMac ? "localhost"
      : null;
    return { name: variable.name, note, selectable: note !== "reserved" && note !== "too-large", checked: note === null };
  });
}

export const LOCAL_VARIABLE_NOTES: Record<LocalVariableNote, string> = {
  cloud: "Already in the cloud",
  localhost: "Points to localhost",
  reserved: "Reserved in the cloud",
  "too-large": "Larger than 16 KiB",
};
