import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it, vi } from "vitest";

const file = new URL("../tab-strip.tsx", import.meta.url);
const source = ts.createSourceFile(file.pathname, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let handler = "";
function visit(node: ts.Node) {
  if (ts.isJsxAttribute(node) && node.name.getText(source) === "onAuxClick" && node.initializer && ts.isJsxExpression(node.initializer)) {
    handler = node.initializer.expression!.getText(source);
  }
  ts.forEachChild(node, visit);
}
visit(source);

function auxClick(button: number, scope: { canClose: boolean; browserWorking?: boolean; browserSessionId?: string }) {
  expect(handler).not.toBe("");
  const onClose = vi.fn();
  const run = runInNewContext(handler, {
    onClose,
    canClose: scope.canClose,
    browserWorking: scope.browserWorking ?? false,
    browserActivity: scope.browserSessionId ? { browserSessionId: scope.browserSessionId } : null,
  });
  const event = { button };
  run(event);
  return { onClose, event };
}

it("closes a closable tab on middle click through the same close path as the ✕", () => {
  const { onClose, event } = auxClick(1, { canClose: true, browserSessionId: "browser-1" });
  expect(onClose).toHaveBeenCalledExactlyOnceWith(event, "browser-1");
});

it("keeps fixed tabs open on middle click", () => {
  expect(auxClick(1, { canClose: false }).onClose).not.toHaveBeenCalled();
});

it("keeps an agent-driven browser open while Stop replaces its ✕", () => {
  expect(auxClick(1, { canClose: true, browserWorking: true }).onClose).not.toHaveBeenCalled();
});

it("ignores other auxiliary buttons", () => {
  expect(auxClick(2, { canClose: true }).onClose).not.toHaveBeenCalled();
  expect(auxClick(3, { canClose: true }).onClose).not.toHaveBeenCalled();
});
