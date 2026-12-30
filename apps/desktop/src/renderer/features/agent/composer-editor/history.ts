import type { Editor } from "@tiptap/core";
import { isHistoryTransaction } from "@tiptap/pm/history";
import { EditorState, type Transaction } from "@tiptap/pm/state";

/** A new draft retires plugin history together with its attachment side store. */
export function resetComposerHistory(editor: Editor): void {
  const { schema, doc, selection, storedMarks, plugins } = editor.state;
  editor.view.updateState(EditorState.create({ schema, doc, selection, storedMarks, plugins }));
}

/** The same as part of a change that leaves the rest of the editor as it is, such as a menu that is open. */
export function forgetHistory(transaction: Transaction, state: EditorState): Transaction {
  const history = state.plugins.find(plugin => isHistoryTransaction(state.tr.setMeta(plugin, true)));
  return history?.spec.state ? transaction.setMeta(history, { historyState: history.spec.state.init({}, state) }) : transaction;
}
