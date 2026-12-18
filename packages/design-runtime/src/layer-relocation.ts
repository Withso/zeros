import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { rebaseDesignHtmlReferences } from "@zeros/design-web";
import { elementRecords, insertDesignHeadMarkup } from "./source";

/** A relocation moves authored markup to another parent or frame, where the
 * ordinary cascade applies to it as to any layer there: contextual
 * selectors, media queries and viewport units are the destination's to
 * resolve, exactly as in the source. What cannot travel is a component
 * instance inside the moving layer, whose definition is expanded per frame. */
export function assertDesignRelocationSource(
  source: string | DefaultTreeAdapterTypes.Document,
  nodeId: string,
): void {
  const moving = elementRecords(typeof source === "string" ? parse(source) : source).find(({ element }) =>
    element.attrs.some(({ name, value }) => name === "data-oid" && value === nodeId),
  )?.element;
  if (!moving) return;
  const pending = [moving];
  while (pending.length) {
    const element = pending.pop()!;
    if (
      element.tagName.includes("-") ||
      element.attrs.some(({ name }) => name === "data-zid")
    )
      throw new Error(
        "This layer cannot be relocated safely: a component instance. Keep it in its current frame or detach the instance first.",
      );
    for (const child of element.childNodes)
      if ("tagName" in child) pending.push(child);
  }
}

export function carryDesignStyles(
  document: DefaultTreeAdapterTypes.Document, source: string, fromFile: string,
  spans: readonly { startOffset: number; endOffset: number }[], destination: string, toFile: string,
  validate?: (markup: string, file: string) => void,
) {
  const dependencies: string[] = [];
  for (const { element } of elementRecords(document)) {
    if (element.tagName !== "style" && !(element.tagName === "link" &&
      element.attrs.some(attr => attr.name === "rel" && attr.value === "stylesheet"))) continue;
    const location = element.sourceCodeLocation;
    if (!location || spans.some(span => location.startOffset >= span.startOffset && location.endOffset <= span.endOffset)) continue;
    const content = rebaseDesignHtmlReferences(source.slice(location.startOffset, location.endOffset), fromFile, toFile, { strict: true });
    if (destination.includes(content)) continue;
    validate?.(content, toFile);
    dependencies.push(content);
  }
  return dependencies.length ? insertDesignHeadMarkup(destination, dependencies.join("\n")) : destination;
}
