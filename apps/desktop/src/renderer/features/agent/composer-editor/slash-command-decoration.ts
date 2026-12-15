import { Extension } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { AvailableCommand } from "../../../platform/bridge/agent-events";
import { SLASH_COMMAND_ACCENT, slashCommandMatches } from "./slash-command-match";

export const slashCommandDecorationKey = new PluginKey<DecorationSet>("composerCommandAccent");

/** Presentation only: commands remain editable text on the wire and in drafts. */
export function slashCommandDecorations(doc: Node, commands: readonly AvailableCommand[]): DecorationSet {
  const plain = commands.filter(command => command.kind !== "skill");
  const decorations: Decoration[] = [];
  doc.descendants((node, position) => {
    if (!node.isText || !node.text) return;
    for (const { from, to, command } of slashCommandMatches(node.text, plain)) {
      decorations.push(Decoration.inline(position + from, position + to, {
        "data-slash-command": command.name,
        class: SLASH_COMMAND_ACCENT,
      }));
    }
  });
  return DecorationSet.create(doc, decorations);
}

export const SlashCommandDecoration = Extension.create<{ commands: () => readonly AvailableCommand[] }>({
  name: "slashCommandDecoration",
  addOptions: () => ({ commands: () => [] }),
  addProseMirrorPlugins() {
    const commands = this.options.commands;
    return [new Plugin({
      key: slashCommandDecorationKey,
      state: {
        init: (_, state) => slashCommandDecorations(state.doc, commands()),
        apply: (transaction, previous) => transaction.docChanged || transaction.getMeta(slashCommandDecorationKey)
          ? slashCommandDecorations(transaction.doc, commands()) : previous,
      },
      props: { decorations: state => slashCommandDecorationKey.getState(state) },
    })];
  },
});
