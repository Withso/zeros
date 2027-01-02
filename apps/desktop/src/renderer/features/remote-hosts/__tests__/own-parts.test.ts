import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The parts of the window that exist only for another computer, or that take
 * its connection by themselves. A missing piece comes by letting the shared
 * part work with a computer, so each part of its own needs a reason here.
 */
const SETTINGS = "Settings of a computer, its people, agents and connection: this Mac and Cloud have nothing of the kind.";
const READS = "A shared part. It reads what a computer has beside the rest.";
const REPLACED = "To be replaced by the shared part: ";
const OWN_PARTS: Record<string, string> = {
  "features/agent/renderers/handover-row.tsx": READS,
  "features/agent/sessions-provider.tsx": READS,
  "features/browser/remote-page-still.tsx": "The page's picture under a note, and its marks. A page there is a view of its own over the window, so nothing can be drawn on it. This Mac's pages stand in the window.",
  "features/dashboard/dashboard-page.tsx": READS,
  "features/remote-hosts/handout-approval.tsx": "Another computer's question about work that a chat hands it, in the shared approval card. Only that computer can say it was answered.",
  "features/remote-hosts/remote-approvals.tsx": `${REPLACED}the approval card.`,
  "features/remote-hosts/remote-chat-dock.tsx": "Answers the shared message box for a chat there. It draws only what came back unsent and \"You can’t run agents\".",
  "features/remote-hosts/remote-computer-expired.tsx": "Says that the computer isn't connected, and what brings it back. This Mac and Cloud are never paired.",
  "features/remote-hosts/remote-interruption.tsx": "Continue checks access and the other computer's queue, then saves the message through the same queue as the message box.",
  "features/remote-hosts/remote-share-dialog.tsx": "Asks before a repository is shared with a computer, which this Mac and Cloud don't need.",
  "features/settings/agents-elsewhere.tsx": SETTINGS,
  "features/settings/kept-approvals.tsx": SETTINGS,
  "features/settings/mac-remote-access.tsx": SETTINGS,
  "features/settings/machine-agent-sign-in.tsx": SETTINGS,
  "features/settings/machine-agents.tsx": SETTINGS,
  "features/settings/machine-controls.tsx": SETTINGS,
  "features/settings/machine-drawer.tsx": SETTINGS,
  "features/settings/machine-pairing.tsx": SETTINGS,
  "features/settings/machine-people-page.tsx": SETTINGS,
  "features/settings/machine-permission-prompt.tsx": SETTINGS,
  "features/settings/machine-update.tsx": SETTINGS,
  "features/settings/machines-panel.tsx": SETTINGS,
  "features/settings/offline-chats.tsx": SETTINGS,
  "features/settings/paired-machines.tsx": SETTINGS,
  "features/settings/remote-access-pause.tsx": SETTINGS,
  "shell/app-sidebar.tsx": READS,
  "shell/command-palette-controller.tsx": READS,
  "shell/conversation/add-workspace-machine.tsx": "Adds a computer from the workspace menu, where this Mac and Cloud are already.",
  "shell/conversation/workspace-branch-label.tsx": READS,
  "shell/conversation/workspace-header.tsx": READS,
  "shell/dispatcher/dispatcher-modal.tsx": READS,
  "shell/terminal/remote-run-log.tsx": "A run's output comes as a log that is read again and again, not as a terminal.",
  "shell/terminal/remote-run.tsx": "Reads a computer's runs for the shared Run button. It shows nothing.",
};

const RENDERER = fileURLToPath(new URL("../../../", import.meta.url));

function ownParts(): string[] {
  return readdirSync(RENDERER, { recursive: true, encoding: "utf8" })
    .map(file => file.replaceAll("\\", "/"))
    .filter(file => file.endsWith(".tsx") && !file.startsWith("harnesses/") && !file.includes("__tests__/"))
    .filter(file => file.startsWith("features/remote-hosts/") || /(^|[/-])(remote|machines?)[-.][^/]*$/.test(file) ||
      /\b(activeRemoteHostBridge|remoteRouter|useRemoteMachines)\b/.test(readFileSync(RENDERER + file, "utf8")))
    .sort();
}

describe("the window's own parts for another computer", () => {
  it("are the ones with a reason, and no other", () => {
    expect(ownParts(), "Let the shared part work with a computer instead. If it really can't, add the file here with the reason.")
      .toEqual(Object.keys(OWN_PARTS).sort());
  });
});
