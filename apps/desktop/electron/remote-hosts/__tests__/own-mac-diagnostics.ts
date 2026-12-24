import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Model } from "./own-mac-proof";
import type { Page } from "@playwright/test";
import { MAC_REFUSALS } from "../../../shared/mac-access";

const labels = new Set([
  "Home", "Workspaces", "My workspaces", "Create workspace", "Create a workspace", "Customize", "Settings",
  "Switch organization", "Close", "Back", "Next", "Skip", "Get started", "Sign in", "Continue", "Cancel",
  "Create", "Create project", "Choose project", "Start from scratch", "Start from scratch Start a fresh repo",
  "Open project", "Open GitHub project", "Browse", "Parent folder", "Project name", "This Mac", "Run on",
  "Cloud", "Publish", "Open", "New tab", "New chat", "Session actions", "Show sidebar", "Hide sidebar",
  "Configure", "Configure models", "Save models", "OpenCode", "Search models", "Agents", "Internal",
  "Remote workspaces", "Machines", "Add machine", "Remote access", "Allow", "Connect", "Invitation",
  "Send message", "Message", "Search", "Done", "Create a private GitHub repo?", "Initialize Git",
  "Remove from account", "Remove", "Forget", "Log out",
]);
const controls = [
  ["data-session-crumb", "Active Local chat"], ["data-workspace-tab", "Local workspace"],
  ["data-model-pill-label", "Model picker"], ["localtest/qwenlocal", "Local Qwen"],
  ["data-remote-chat-dock", "Remote chat"], ["create-workspace-title", "Create a workspace"],
  ["data-composer-ask", "Local composer"], ["data-app-rail", "App rail"],
] as const;
/** What `host invite` can answer instead of an invitation. Its output itself never leaves here: it may hold one. */
export const INVITE_WORDS = [
  "Choose the Zeros app with", "Expected host invite", "The host could not issue an invitation", "This computer needs to reach Zeros",
  "hasn't reached Zeros for too long", "Pairing refused", "Pairing cancelled or expired", "Check that the Relay host is online", ...Object.values(MAC_REFUSALS), "it said nothing known",
];
const known = new Set([
  ...INVITE_WORDS.map(words => "Invitation unavailable: " + words),
  "OpenCode is unavailable in Create", "GitHub publishing is not off", "Local project not selected", "No Local chat selected", "Different Local chat selected",
  "Missing Local service owner", "The packaged engine is not the sole Local writer", "Step unavailable",
  "Invitation unavailable", "Missing confirmation", "Pairing refused", "Duplicate message", "Expected a fresh profile",
  "No packaged connector", "Unexpected delivery", "Connector replaced", "Writer changed", "The switch went off",
  "The chat went away", "It was not away", "It still says Offline", "The request stayed until the turn was over",
  "Unexpected power assertion", "Still on: the switch", "Still on: the host", "Still on: the connector", "Still on: the login item", "The login item is gone", "The pairings always ended first", "macOS never asked", "Nobody answered macOS", "It stayed off after the answer", "Something stayed on after the kill", "Served before the account could be read", ...["switch", "engine", "host", "connector", "account-in-the-window", "account-in-main"].map(part => `Not served again: ${part} is missing`), "Nothing to refuse from the window", "Served again, and the switch shows off", "The other computer gave up", "It said why it wasn't reachable", "Not a login item", "A removed computer said something",
  "It came back by itself", "The switch came back on", "The switch stayed on", "It was on for somebody else", "The other account's removal ended it",
  "Not one workspace to archive", "Something changed though it was not archived", "It was installed all the same", "It was not installed", "The percentage did not only rise",
  "It asks for ChatGPT", "Another Git action is there too", "There is a pull request",
  "The list couldn't be read", "More than one row", "The row stayed", "A computer is still in the account",
]);

// Playwright's message can include the filled value, DOM fragments and a whole
// call log. Only recognized literals and the first test source location leave here.
export function describeFailure(error: unknown, buttons: string[], dialogs: string[]) {
  const raw = error instanceof Error ? error : new Error();
  const first = raw.message.split("\n")[0]!.trim();
  const timeout = first.match(/^(?:locator\.[a-zA-Z]+: )?Timeout \d+ms exceeded\.$/)?.[0];
  const waiting = raw.message.split("\n").find(line => line.includes("waiting for ")) ?? first;
  const target = [...waiting.matchAll(/(?:name: |getByPlaceholder\()['"]([^'"]+)['"]/g)].at(-1)?.[1];
  const fixed = (values: string[]) => [...new Set(values.filter(value => labels.has(value)))];
  return {
    type: /^(?:Error|TypeError|RangeError|TimeoutError|AssertionError|SqliteError|SyntaxError|TargetClosedError)$/.test(raw.name) ? raw.name : "Error",
    source: raw.stack?.match(/(?:^|[\\/])((?:installed-own-mac|installed-desktop\.test|own-mac-proof|two-mac-proof|removal-proof|last-clicks)\.ts:\d+):\d+/m)?.[1] ?? "unknown",
    message: known.has(first) || /^Duplicate message: [A-Z][a-z]+(?: [a-z]+){0,2}$/.test(first) ? first : timeout ?? (first.includes("strict mode violation") ? "More than one control matched" :
      raw.name === "AssertionError" ? "Assertion failed" : "Action failed"),
    control: target && labels.has(target) ? target : controls.find(([key]) => waiting.includes(key))?.[1] ??
      (waiting.includes("getByRole('switch')") ? "Create a private GitHub repo" : "unknown"),
    buttons: fixed(buttons), dialogs: fixed(dialogs),
  };
}

export async function saveWindow(page: Page, folder?: string) {
  if (!folder) return false;
  try {
    const stat = lstatSync(folder);
    if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o022)) return false;
    const bytes = await page.screenshot({
      timeout: 5000, animations: "disabled",
      mask: [page.locator('input,textarea,[contenteditable=true],[data-session-crumb],[data-chat-id],[data-remote-chat-dock],.font-mono,[data-sonner-toast]')],
      style: '[data-app-rail] img, [role="log"], [data-message-id], [data-workspace-tab], [data-session-switcher] { visibility: hidden !important }',
    });
    writeFileSync(join(folder, "own-mac-window.png"), bytes, { flag: "wx", mode: 0o600 });
    return true;
  } catch { return false; }
}

/** How often the app asked Zeros, and why a sign-in failed: route names, counts and codes, as the app logs them. */
export function reportRequests(log: string) {
  let lines: string[] = [];
  try { lines = readFileSync(log, "utf8").split("\n"); } catch { /* It never started. */ }
  const said = lines.map(line => /(?:\[cloud-requests\] window|\[Zeros\] workos-signin) [\w =:,.-]{1,400}$/.exec(line)?.[0]).filter(Boolean).slice(-6);
  for (const line of said) process.stderr.write("\nzeros-own-mac-log " + line + "\n");
}

export async function reportOwnMacFailure(error: unknown, page: Page | undefined, folder?: string, state?: Pick<Model, "openCode" | "storedChat">) {
  const names = async (selector: string) => page?.locator(selector).evaluateAll(nodes => nodes.map(node => {
    const label = node.getAttribute("aria-labelledby");
    return (node.getAttribute("aria-label") || (label && node.ownerDocument.getElementById(label)?.textContent) ||
      node.textContent || "").trim().replace(/\s+/g, " ");
  })).catch(() => []) ?? [];
  const [buttons, dialogs] = await Promise.all([
    names('button:visible,[role=button]:visible'), names('[role=dialog]:visible,[role=alertdialog]:visible'),
  ]);
  const detail = describeFailure(error, buttons, dialogs);
  const saved = page && await saveWindow(page, folder);
  const picture = saved ? "own-mac-window.png saved privately for the operator to inspect and delete" : "unavailable";
  process.stderr.write("\nzeros-own-mac-failure " + JSON.stringify({ ...detail, picture, openCode: state?.openCode, storedChat: state?.storedChat }) + "\n");
  return new Error([detail.type, detail.message, detail.source, detail.control].join(" | "));
}
