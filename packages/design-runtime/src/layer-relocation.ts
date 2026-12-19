import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { rebaseDesignHtmlReferences } from "@zeros/design-web";
import { elementRecords, insertDesignHeadMarkup } from "./source";

/** A linked host can travel only when the destination resolves it from
 * the same checked registry. Generated instance internals cannot travel. */
export function assertDesignRelocationSource(
  source: string | DefaultTreeAdapterTypes.Document,
  nodeId: string,
  components?: ReadonlyMap<string, string>,
): void {
  const moving = elementRecords(typeof source === "string" ? parse(source) : source).find(({ element }) =>
    element.attrs.some(({ name, value }) => name === "data-oid" && value === nodeId),
  )?.element;
  if (!moving) return;
  const pending = [moving];
  while (pending.length) {
    const element = pending.pop()!;
    if (
      (element.tagName.includes("-") && !(element.tagName.startsWith("zd-") && components?.has(element.tagName.slice(3)))) ||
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
