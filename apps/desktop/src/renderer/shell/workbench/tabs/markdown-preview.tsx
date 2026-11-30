import { memo, useMemo, type SyntheticEvent } from "react";
import { parseFragment, serialize, type DefaultTreeAdapterMap } from "parse5";

import { renderMarkdownSegments } from "@/renderer/features/agent/markdown";
import { MarkdownCodeBlock } from "@/renderer/features/agent/renderers/markdown-code-block";
import { markdownLinkTarget } from "./markdown-links";

function linkedFile(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null;
  return target.closest("[data-file-path]")?.getAttribute("data-file-path") || null;
}

type HtmlNode = DefaultTreeAdapterMap["childNode"];

function addHeadingFragments(html: string, used: Map<string, number>): string {
  if (!/<h[1-6]\b/.test(html)) return html;
  const fragment = parseFragment(html);
  const textOf = (node: HtmlNode): string =>
    "value" in node ? node.value : "childNodes" in node ? node.childNodes.map(textOf).join("") : "";
  const visit = (node: HtmlNode) => {
    if (!("tagName" in node)) return;
    if (/^h[1-6]$/.test(node.tagName)) {
      const base = textOf(node).trim().toLowerCase().replace(/[^\p{L}\p{N}\p{M}_ -]/gu, "").replace(/ /g, "-");
      if (!base) return;
      let slug = base;
      let index = used.get(base) ?? 0;
      while (used.has(slug)) slug = `${base}-${++index}`;
      used.set(base, index);
      used.set(slug, slug === base ? index : 0);
      node.attrs.push({ name: "data-markdown-heading", value: slug });
      node.attrs.push({ name: "tabindex", value: "-1" });
    } else {
      node.childNodes.forEach(visit);
    }
  };
  fragment.childNodes.forEach(visit);
  return serialize(fragment);
}

/** A `.md` file reads like an agent answer: the chat's markdown
 *  (`.zeros-agent-md`) in a centred column, fences as highlighted code cards.
 *  Its links to files are the chat's file references, resolved from `path`,
 *  and open through `onOpenFile`; without it they stay links. Inline code
 *  stays code, since a document's paths have no one root. */
export const MarkdownPreview = memo(function MarkdownPreview({
  markdown,
  path,
  onOpenFile,
  onWarmFile,
}: {
  markdown: string;
  path: string;
  onOpenFile?: (path: string) => void;
  onWarmFile?: (path: string) => void;
}) {
  const linked = onOpenFile !== undefined;
  const segments = useMemo(() => {
    const used = new Map<string, number>();
    return renderMarkdownSegments(markdown, {
      fileLink: (href) => (linked ? markdownLinkTarget(href, path) : null),
    }).map(segment => segment.type === "html"
      ? { ...segment, html: addHeadingFragments(segment.html, used) } : segment);
  }, [markdown, path, linked]);
  const open = (event: SyntheticEvent) => {
    const file = linkedFile(event.target);
    if (!file || !onOpenFile) return;
    event.preventDefault();
    onOpenFile(file);
  };
  const warm = (event: SyntheticEvent) => {
    const file = linkedFile(event.target);
    if (file) onWarmFile?.(file);
  };
  const click = (event: SyntheticEvent<HTMLDivElement>) => {
    const href = event.target instanceof Element
      ? event.target.closest("a")?.getAttribute("href") : null;
    if (!href?.startsWith("#")) {
      open(event);
      return;
    }
    event.preventDefault();
    let fragment: string;
    try { fragment = decodeURIComponent(href.slice(1)); } catch { return; }
    const heading = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[data-markdown-heading]"))
      .find(element => element.getAttribute("data-markdown-heading") === fragment);
    heading?.focus({ preventScroll: true });
    heading?.scrollIntoView({ block: "start" });
  };
  return (
    <div
      className="zeros-agent-md text-fg1 mx-auto max-w-3xl min-w-0 select-text leading-relaxed"
      onClick={click}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") open(event);
      }}
      onPointerOver={warm}
      onFocus={warm}
    >
      {segments.map((segment, index) =>
        segment.type === "code" ? (
          <MarkdownCodeBlock key={index} code={segment.code} lang={segment.lang} />
        ) : (
          <div
            key={index}
            className="zeros-md-prose"
            dangerouslySetInnerHTML={{ __html: segment.html }}
          />
        ),
      )}
    </div>
  );
});
