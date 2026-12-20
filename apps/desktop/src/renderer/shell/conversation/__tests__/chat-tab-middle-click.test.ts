import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it, vi } from "vitest";

const file = new URL("../chat-tabs.tsx", import.meta.url);
const source = ts.createSourceFile(file.pathname, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let handler = "";
function visit(node: ts.Node) {
  if (ts.isJsxAttribute(node) && node.name.getText(source) === "onAuxClick" && node.initializer && ts.isJsxExpression(node.initializer)) {
    handler = node.initializer.expression!.getText(source);
  }
  ts.forEachChild(node, visit);
}
visit(source);

function auxClick(button: number, scope: { readOnly?: boolean; renaming?: boolean } = {}) {
  expect(handler).not.toBe("");
  const onClose = vi.fn();
  const chat = { id: "chat-1" };
  const run = runInNewContext(handler, {
    onClose,
    chat,
    readOnly: scope.readOnly ?? false,
    renaming: scope.renaming ?? false,
  });
  const event = { button };
  run(event);
  return { onClose, chat, event };
}

it("closes a chat tab on middle click through the same close path as the ✕", () => {
  const { onClose, chat, event } = auxClick(1);
  expect(onClose).toHaveBeenCalledExactlyOnceWith(chat, event);
});

it("keeps the tab open where the ✕ is hidden", () => {
  expect(auxClick(1, { readOnly: true }).onClose).not.toHaveBeenCalled();
  expect(auxClick(1, { renaming: true }).onClose).not.toHaveBeenCalled();
});

it("ignores other auxiliary buttons", () => {
  expect(auxClick(2).onClose).not.toHaveBeenCalled();
});
