import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it, vi } from "vitest";

const file = new URL("../tab-strip.tsx", import.meta.url);
const source = ts.createSourceFile(file.pathname, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let handler = "";
function visit(node: ts.Node) {
  if (ts.isJsxAttribute(node) && node.name.getText(source) === "onKeyDown" &&
      ts.isJsxExpression(node.initializer!)) handler = node.initializer.expression!.getText(source);
  ts.forEachChild(node, visit);
}
visit(source);

it.each(["Enter", " "])("leaves %j on the nested Close button and activates the tab itself", (key) => {
  const onActivate = vi.fn();
  const onKeyDown = runInNewContext(handler, { onActivate });
  const tab = {}, close = {}, preventDefault = vi.fn();
  onKeyDown({ key, target: close, currentTarget: tab, preventDefault });
  expect(preventDefault).not.toHaveBeenCalled();
  expect(onActivate).not.toHaveBeenCalled();
  onKeyDown({ key, target: tab, currentTarget: tab, preventDefault });
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(onActivate).toHaveBeenCalledOnce();
});
