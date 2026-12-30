import { readFileSync } from "node:fs";
import ts from "typescript";

const handlers = new Map<string, string>();
for (const [file, names] of [
  ["use-queued-edit.ts", ["writtenSince", "saveQueuedEdit", "sendNowQueued", "deleteQueued"]],
  ["agent-chat.tsx", ["queueActions"]],
] as const) {
  const ast = ts.createSourceFile(file, readFileSync(new URL(`../../${file}`, import.meta.url), "utf8"),
    ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && (names as readonly string[]).includes(node.name.getText(ast)))
      handlers.set(node.name.getText(ast), `const ${node.getText(ast)};`);
    ts.forEachChild(node, visit);
  };
  visit(ast);
  for (const name of names) if (!handlers.has(name)) throw new Error(`Missing ${name} in ${file}`);
}

/**
 * The real handlers for a waiting message, both halves of them: the message
 * box's, and what a Local or Cloud chat answers it with. To run where the
 * chat's own names stand; it declares `saveQueuedEdit`, `sendNowQueued` and
 * `deleteQueued`.
 */
export const QUEUED_EDIT_HANDLERS = ts.transpileModule(`
${handlers.get("queueActions")}
// The box's names for the same things.
const queue = queueActions, editingRef = editingQueuedRef, selectedRef = queueSelectedRef, setSelectedId = setQueueSelectedId,
  saveInFlightRef = queueSaveInFlightRef, generationRef = queueEditGenerationRef, rows = dockQueue, messages = queuedMessages,
  editor = { serialize: serializeComposerState, hasPendingAttachmentReads: composerAttachmentsReading, waitForAttachmentReads: waitForComposerAttachmentReads };
${["writtenSince", "saveQueuedEdit", "sendNowQueued", "deleteQueued"].map(name => handlers.get(name)).join("\n")}
`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
