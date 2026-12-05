import {
  isWorkspaceNumber,
  workspaceNumberLabel,
} from "@zeros/protocol/local-orchestration";

import { UNTITLED_WORKSPACE_TITLE } from "../../../../shared/workspace-title";
export { cloudWorkspaceDocumentTitle, UNTITLED_WORKSPACE_TITLE } from "../../../../shared/workspace-title";

/** Titles a chat carries before it is named. The first other title one of a
 * workspace's chats receives becomes the workspace's title. */
const UNNAMED_CHAT_TITLES: ReadonlySet<string> = new Set(["", "Untitled", "New chat"]);

export function isNamedChatTitle(title: string | null | undefined): boolean {
  return !UNNAMED_CHAT_TITLES.has((title ?? "").trim());
}

/** A prepared Local workspace is "Untitled" (and `w-<n>`) from its first
 * frame, exactly as the row that replaces it. An engine that predates numbers
 * keeps naming the pending row by its branch. */
export function pendingWorkspaceIdentity(prepared: {
  number?: number;
}): { label?: string; number?: number } {
  return prepared.number === undefined
    ? {}
    : { label: UNTITLED_WORKSPACE_TITLE, number: prepared.number };
}

/** Two new workspaces would both read "Untitled": the sidebar adds the number the column header shows. */
export function distinctUntitledLabel(label: string, number: number | null | undefined): string {
  return label === UNTITLED_WORKSPACE_TITLE && isWorkspaceNumber(number)
    ? `${label} ${workspaceNumberLabel(number)}`
    : label;
}

/** `w-310`: the workspace's permanent number within its owner, which the
 * column header shows. Null for a row without one (a folder, an older engine
 * or control plane). */
export function workspaceNumberName(
  workspace: { number?: number | null } | null | undefined,
): string | null {
  return workspace && isWorkspaceNumber(workspace.number)
    ? workspaceNumberLabel(workspace.number)
    : null;
}
