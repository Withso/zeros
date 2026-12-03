import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it, vi } from "vitest";

const file = new URL("../tab-strip.tsx", import.meta.url);
const source = ts.createSourceFile(file.pathname, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let handler = "";
let pointerHandler = "";
function visit(node: ts.Node) {
  if (ts.isJsxAttribute(node) && node.initializer && ts.isJsxExpression(node.initializer)) {
    const name = node.name.getText(source);
    if (name === "onKeyDown") handler = node.initializer.expression!.getText(source);
    if (name === "onPointerDown") pointerHandler = node.initializer.expression!.getText(source);
  }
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

it("activates on primary pointerdown without preventing native drag", () => {
  expect(pointerHandler).not.toBe("");
  const onActivate = vi.fn();
  class ElementStub {
    closest() { return null; }
  }
  const onPointerDown = runInNewContext(pointerHandler, { onActivate, Element: ElementStub });
  const preventDefault = vi.fn();

  onPointerDown({ button: 0, isPrimary: true, target: new ElementStub(), preventDefault });

  expect(onActivate).toHaveBeenCalledOnce();
  expect(preventDefault).not.toHaveBeenCalled();
});

it("leaves a Ctrl+primary pointerdown to the native context menu", () => {
  expect(pointerHandler).not.toBe("");
  const onActivate = vi.fn();
  class ElementStub {
    closest() { return null; }
  }
  const onPointerDown = runInNewContext(pointerHandler, { onActivate, Element: ElementStub });

  onPointerDown({ button: 0, isPrimary: true, ctrlKey: true, target: new ElementStub() });

  expect(onActivate).not.toHaveBeenCalled();
});

it("leaves secondary pointers and nested tab controls alone", () => {
  expect(pointerHandler).not.toBe("");
  const onActivate = vi.fn();
  class ElementStub {
    constructor(private readonly insideButton: boolean) {}
    closest() { return this.insideButton ? this : null; }
  }
  const onPointerDown = runInNewContext(pointerHandler, { onActivate, Element: ElementStub });

  onPointerDown({ button: 2, isPrimary: true, target: new ElementStub(false) });
  onPointerDown({ button: 0, isPrimary: false, target: new ElementStub(false) });
  onPointerDown({ button: 0, isPrimary: true, target: new ElementStub(true) });

  expect(onActivate).not.toHaveBeenCalled();
});
