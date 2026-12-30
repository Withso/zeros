import {
  Fragment,
  createElement,
  memo,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { parseFragment, serialize, type DefaultTreeAdapterMap } from "parse5";
import { normalizeExternalHttpUrl } from "@zeros/protocol/external-url";
import { useLocalLinks } from "./context";
import { createLiveBlocks, tableSource, tailTable, type DrawNode, type HtmlNode } from "./live-blocks";
import { chipLink, chipLinkInScope, localLinkSpans, mayContainChipLinks } from "./model";
import { LocalLinkPill } from "./pill";
import { useWorkspaceLinkRef } from "@/renderer/platform/workspace-link-origin";
import { canOpenPathLocally } from "@/renderer/platform/app";
import { chatMarkdownPathTarget } from "../chat-markdown-path";
import { MarkdownTable } from "../renderers/markdown-table";
import { WorkspaceMarkdownImage } from "../renderers/workspace-markdown-image";
import { isCloudWorkspace } from "@/renderer/platform/bridge/cloud-workspace-key";
import { useBridgeStatus } from "@/renderer/platform/bridge/use-bridge";
import { isLoopbackUrl, leadsToThisComputer } from "@/renderer/shell/workbench/tabs/localhost-url";

function webLinkSpans(text: string) {
  const spans: { start: number; end: number; href: string }[] = [];
  for (const match of text.matchAll(/(?<![\w/])https?:\/\/[^\s<>"'`]+/gi)) {
    const url = match[0];
    let parentheses = 0;
    // A closing bracket can be the end of the IPv6 host itself.
    const hostEnd = /^https?:\/\/\[[\da-f:.]+\]/i.exec(url)?.[0].length ?? 0;
    let end = url.length;
    for (const char of url) {
      if (char === "(") parentheses++;
      if (char === ")") parentheses--;
    }
    while (end > hostEnd && (/[.,!?;:\]}]/.test(url[end - 1]) || (url[end - 1] === ")" && parentheses < 0))) {
      if (url[--end] === ")") parentheses++;
    }
    const written = url.slice(0, end);
    const href = normalizeExternalHttpUrl(written);
    if (href) spans.push({ start: match.index, end: match.index + end, href: isLoopbackUrl(href) ? written : href });
  }
  return spans;
}

export const LocalLinkText = memo(function LocalLinkText({
  text,
  webLinks = false,
  onOpenPreview,
}: {
  text: string;
  webLinks?: boolean;
  onOpenPreview?: (url: string) => boolean;
}) {
  const { enabled, cloud, computers, scheme } = useLocalLinks();
  const spans = useMemo(() => {
    const local = enabled || cloud || computers ? localLinkSpans(text, scheme, { enabled, cloud, computers }) : [];
    if (!webLinks) return local;
    const ordered = [...local, ...webLinkSpans(text)].sort((a, b) => a.start - b.start);
    let end = 0;
    return ordered.filter((span) => {
      if (span.start < end) return false;
      end = span.end;
      return true;
    });
  }, [enabled, cloud, computers, scheme, text, webLinks]);
  if (spans.length === 0) return <>{text}</>;
  return (
    <>
      {spans.map((span, i) => (
        <Fragment key={span.start}>
          {text.slice(i ? spans[i - 1].end : 0, span.start)}
          {"link" in span ? <LocalLinkPill href={span.href} /> : (
            <a className="zeros-message-link" href={span.href} target="_blank" rel="noopener noreferrer"
              data-local-preview={isLoopbackUrl(span.href) ? "" : undefined}
              onClick={(event) => {
                event.stopPropagation();
                if (leadsToThisComputer(span.href) && onOpenPreview?.(span.href)) event.preventDefault();
              }}>
              {text.slice(span.start, span.end)}
            </a>
          )}
        </Fragment>
      ))}
      {text.slice(spans[spans.length - 1].end)}
    </>
  );
});

const VOID = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);
const VERBATIM = new Set([
  "pre",
  "a",
  "button",
  "summary",
  "select",
  "textarea",
]);
const BOOLEAN = new Set(["checked", "disabled", "readonly", "open", "reversed", "hidden", "controls"]);
const ATTR_NAMES: Record<string, string> = {
  class: "className",
  for: "htmlFor",
  tabindex: "tabIndex",
  colspan: "colSpan",
  rowspan: "rowSpan",
  datetime: "dateTime",
  srcset: "srcSet",
  readonly: "readOnly",
};

function reactStyle(value: string): CSSProperties | undefined {
  if (typeof document === "undefined") return undefined;
  const style = document.createElement("span").style;
  style.cssText = value;
  const result: Record<string, string> = {};
  for (let i = 0; i < style.length; i++) {
    const property = style.item(i);
    const key = property.startsWith("--")
      ? property
      : property.replace(/-([a-z])/g, (_, letter: string) =>
          letter.toUpperCase(),
        );
    result[key] = style.getPropertyValue(property);
  }
  return result;
}

/** Input is already sanitized by markdown.ts. Transform only the rendered
 * prose; fenced/nested pre blocks and raw tool output keep their exact code.
 * No query or scheme is ever promoted into an executable URL. */
export const LocalLinkHtml = memo(function LocalLinkHtml({
  html,
  className,
  id,
  workspaceCwd,
  workspaceActive = true,
  openImages = false,
  links = true,
  live = false,
  writing = false,
}: {
  html: string;
  className?: string;
  id?: string;
  workspaceCwd?: string | null;
  workspaceActive?: boolean;
  /** The container delegates `data-file-path` activation (chat replies). */
  openImages?: boolean;
  /** Links to chats and workspaces become chips. */
  links?: boolean;
  /** The answer is being written: its finished blocks keep their elements. */
  live?: boolean;
  /** More of this text may still arrive at its end. */
  writing?: boolean;
}) {
  const { enabled, cloud: cloudLinks, computers, scheme } = useLocalLinks();
  const linkSurface = useWorkspaceLinkRef();
  const cloud = isCloudWorkspace(workspaceCwd);
  const cloudConnected = useBridgeStatus(cloud ? workspaceCwd : null) === "connected";
  // Once drawn block by block, it stays so: the end of the answer, a table or
  // a chip must not replace what a person is reading or has selected.
  const [apart, setApart] = useState(live);
  if (live && !apart) setApart(true);
  const [readBlocks] = useState(createLiveBlocks);
  const hasLocalLinks = links && mayContainChipLinks(html, scheme, { enabled, cloud: cloudLinks, computers });
  const hasWorkspaceImages = html.includes("data-workspace-image=");
  const gateFileLinks = workspaceCwd !== undefined && !canOpenPathLocally(workspaceCwd) &&
    (html.includes('data-file-path="/') || html.includes('data-file-path="~/'));
  const transformed = hasLocalLinks || hasWorkspaceImages || gateFileLinks;
  const draw = useMemo((): DrawNode => {
    const scope = { enabled, cloud: cloudLinks, computers };
    const render = (node: HtmlNode, key: number, growing?: HtmlNode, verbatim = false): ReactNode => {
      if (node.nodeName === "#text") {
        const { value } = node as DefaultTreeAdapterMap["textNode"];
        return hasLocalLinks && !verbatim && mayContainChipLinks(value, scheme, scope) ? <LocalLinkText key={key} text={value} /> : value;
      }
      if (!("tagName" in node)) return null;
      const attrs = Object.fromEntries(
        node.attrs.map((attr) => [attr.name, attr.value]),
      );
      const href = attrs["data-local-link"] ?? attrs.href;
      const link = hasLocalLinks && !verbatim && node.tagName === "a" && href ? chipLink(href, scheme) : null;
      if (link && chipLinkInScope(link, scope))
        return (
          <LocalLinkPill key={key} href={href} />
        );
      const props: Record<string, unknown> = {};
      for (const [name, value] of Object.entries(attrs)) {
        if (name.startsWith("on")) continue;
        if (name === "style") props.style = reactStyle(value);
        else if (BOOLEAN.has(name)) props[ATTR_NAMES[name] ?? name] = true;
        else props[ATTR_NAMES[name] ?? name] = value;
      }
      const file = attrs["data-file-path"];
      if (gateFileLinks && file && (
        (cloud && file.startsWith("/") && !cloudConnected) ||
        !chatMarkdownPathTarget(file, workspaceCwd, false)
      )) {
        delete props["data-file-path"];
        delete props.role;
        delete props.tabIndex;
        delete props.title;
        delete props.className;
      }
      const reference = attrs["data-workspace-image"];
      if (node.tagName === "img" && reference) {
        delete props["data-workspace-image"];
        if (workspaceCwd && workspaceActive)
          return <WorkspaceMarkdownImage {...props} key={key} cwd={workspaceCwd} reference={reference} openable={openImages} />;
        return null;
      }
      const source = tableSource(node);
      if (source !== undefined && !verbatim) {
        const table = apart || transformed
          ? { children: node.childNodes.map((child, index) => render(child, index, growing)) }
          : { dangerouslySetInnerHTML: { __html: serialize(node) } };
        return <MarkdownTable key={key} source={source} growing={node === growing} {...table} />;
      }
      if (VOID.has(node.tagName)) return createElement(node.tagName, { ...props, key });
      // Sanitized HTML controls and foreign anchors must not gain a nested button.
      if (
        (VERBATIM.has(node.tagName) && !hasWorkspaceImages && !apart) ||
        node.namespaceURI !== "http://www.w3.org/1999/xhtml"
      )
        return createElement(node.tagName, {
          ...props, key,
          dangerouslySetInnerHTML: { __html: serialize(node) },
        });
      return createElement(node.tagName, { ...props, key },
        node.childNodes.map((child, index) => render(child, index, growing, verbatim || VERBATIM.has(node.tagName))));
    };
    return render;
  }, [enabled, cloudLinks, computers, scheme, workspaceCwd, workspaceActive, openImages, cloud, cloudConnected,
    apart, transformed, hasLocalLinks, hasWorkspaceImages, gateFileLinks]);
  const content = useMemo(() => {
    if (apart) return readBlocks(html, draw, { live, writing });
    if (!transformed && !html.includes("data-table-source=")) return null;
    const nodes = parseFragment(html).childNodes;
    const growing = writing ? tailTable(nodes) : undefined;
    return nodes.map((node, index) => draw(node, index, growing));
  }, [html, draw, apart, readBlocks, live, writing, transformed]);
  return content === null ? (
    <div
      ref={linkSurface}
      id={id}
      className={className}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  ) : (
    <div ref={linkSurface} id={id} className={className}>
      {content}
    </div>
  );
});
