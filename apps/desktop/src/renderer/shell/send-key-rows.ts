import { useMemo } from "react";

import type { ShortcutState } from "../../../shared/shortcut-changes";
import type { ShortcutDef } from "../../../shared/shortcut-table";
import { sendKeyNames, useSendKey, type SendKey } from "../features/settings/send-key";

interface Row {
  shortcut: ShortcutDef;
  slots: ShortcutState[];
}

/** The rows of the shortcuts list for the chosen "Send messages with". Only the message box's own rows differ. */
export function sendKeyRows<R extends Row>(rows: R[], sendKey: SendKey): R[] {
  if (sendKey === "enter") return rows;
  const send = sendKeyNames(sendKey).written;
  const changed: Record<string, Partial<ShortcutDef> & { keys: string[] }> = {
    "send-message": { keys: [send] },
    "send-now": { label: "Send now (on a selected queued message)", keys: [send] },
    "insert-line-break": { keys: ["↵", "⇧↵"] },
  };
  return rows.map((row) => {
    const change = Object.hasOwn(changed, row.shortcut.id) ? changed[row.shortcut.id] : null;
    if (!change) return row;
    const shortcut = { ...row.shortcut, ...change };
    return { ...row, shortcut, slots: change.keys.map((keys, index) => ({
      id: index ? `${shortcut.id}.${index + 1}` : shortcut.id, row: shortcut, standard: keys, now: { keys }, change: null })) };
  });
}

export function useSendKeyRows<R extends Row>(rows: R[]): R[] {
  const sendKey = useSendKey();
  return useMemo(() => sendKeyRows(rows, sendKey), [rows, sendKey]);
}
