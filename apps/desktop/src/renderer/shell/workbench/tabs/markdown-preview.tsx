import { memo, useMemo, type ComponentType, type SyntheticEvent } from "react";
import { parseFragment, serialize, type DefaultTreeAdapterMap } from "parse5";
import { Braces, Calendar, Hash, SquareCheck, Tag, Text } from "lucide-react";

import { LocalLinkHtml } from "@/renderer/features/agent/local-links/text";
import { renderMarkdownSegments } from "@/renderer/features/agent/markdown";
import { MarkdownCodeBlock } from "@/renderer/features/agent/renderers/markdown-code-block";
import type { RunnableText } from "@/renderer/features/command-runs/block-run";
import { useFileRuns } from "@/renderer/features/command-runs/file-runs";
import { Badge, Checkbox } from "@/renderer/shared/ui/primitives";
import { markdownLinkTarget } from "./markdown-links";
import { splitFrontMatter, type FrontMatter, type FrontMatterValue } from "./markdown-front-matter";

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
  runs,
}: {
  markdown: string;
  path: string;
  onOpenFile?: (path: string) => void;
  onWarmFile?: (path: string) => void;
  /** Where its commands can run. */
  runs?: RunnableText;
}) {
  const linked = onOpenFile !== undefined;
  const frontMatter = useMemo(() => splitFrontMatter(markdown), [markdown]);
  const body = frontMatter ? frontMatter.body : markdown;
  const segments = useMemo(() => {
    const used = new Map<string, number>();
    return renderMarkdownSegments(body, {
      fileLink: (href) => (linked ? markdownLinkTarget(href, path) : null),
    }).map(segment => segment.type === "html"
      ? { ...segment, html: addHeadingFragments(segment.html, used) } : segment);
  }, [body, path, linked]);
  const { places, runs: running } = useFileRuns(runs, segments);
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
  const page = (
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
          <MarkdownCodeBlock key={index} code={segment.code} lang={segment.lang} open={segment.open} index={places[index]} runs={running} />
        ) : (
          <LocalLinkHtml key={index} className="zeros-md-prose" html={segment.html} />
        ),
      )}
    </div>
  );
  // The header sits outside the prose so the page's own list, checkbox and
  // spacing rules never reshape it.
  return frontMatter ? (
    <div className="mx-auto max-w-3xl min-w-0">
      <FrontMatterProperties frontMatter={frontMatter} />
      {page}
    </div>
  ) : page;
});

const PROPERTY_ICON: Record<FrontMatterValue["kind"], ComponentType<{ className?: string }>> = {
  text: Text,
  number: Hash,
  date: Calendar,
  boolean: SquareCheck,
  list: Tag,
  raw: Braces,
};

/** A page's YAML or TOML header as a compact, read-only property list: icon
 *  and key on the left, the value on the right. A header that can't be read
 *  as properties shows as its code. */
function FrontMatterProperties({ frontMatter }: { frontMatter: FrontMatter }) {
  const { properties } = frontMatter;
  return (
    <section
      aria-label="Properties"
      data-testid="markdown-front-matter"
      className="border-border1 mb-5 border-b pb-3"
    >
      <div className="text-fg3 mb-1 text-xs">Properties</div>
      {properties ? (
        <dl className="m-0 grid grid-cols-[minmax(0,12rem)_minmax(0,1fr)] gap-x-4 text-xs">
          {properties.map(({ key, value }, index) => {
            const Icon = PROPERTY_ICON[value.kind];
            return (
              <div key={`${index}:${key}`} className="contents">
                <dt className="text-fg3 flex min-h-7 min-w-0 items-start gap-2 py-1.5">
                  <Icon className="mt-px size-3.5 shrink-0" />
                  <span className="min-w-0 truncate" title={key}>{key}</span>
                </dt>
                <dd className="text-fg1 m-0 flex min-h-7 min-w-0 items-start py-1.5">
                  <PropertyValue name={key} value={value} />
                </dd>
              </div>
            );
          })}
        </dl>
      ) : (
        <MarkdownCodeBlock code={frontMatter.source} lang={frontMatter.format} />
      )}
    </section>
  );
}

function PropertyValue({ name, value }: { name: string; value: FrontMatterValue }) {
  switch (value.kind) {
    case "boolean":
      return (
        <span className="flex h-4 items-center">
          <Checkbox checked={value.value} disabled onChange={() => {}} aria-label={name} />
        </span>
      );
    case "list":
      return value.items.length ? (
        <span className="-my-0.5 flex min-w-0 flex-wrap gap-1">
          {value.items.map((item, index) => (
            <Badge key={`${index}:${item}`} className="max-w-full">
              <span className="truncate">{item}</span>
            </Badge>
          ))}
        </span>
      ) : <span className="text-fg3">Empty</span>;
    case "raw":
      return <span className="min-w-0 font-code whitespace-pre-wrap">{value.text}</span>;
    default:
      return value.text
        ? <span className="min-w-0 break-words whitespace-pre-wrap">{value.text}</span>
        : <span className="text-fg3">Empty</span>;
  }
}
