const BLOCK_GAP = "\n\n";

function fence(text: string, minimum: number): string {
  let length = minimum;
  for (const run of text.matchAll(/`+/g)) length = Math.max(length, run[0].length + 1);
  return "`".repeat(length);
}

type RenderNode = (node: Node, lineStart?: boolean, literal?: boolean) => string;

function children(render: RenderNode, element: Node, lineStart = true, literal = true): string {
  const nodes = Array.from(element.childNodes);
  return nodes.reduce((text, node, index) => {
    const next = render(node, text ? text.endsWith("\n") : lineStart, literal);
    if (next.includes("\n") && !next.trim() && (text.endsWith(BLOCK_GAP) ||
        nodes[index + 1] && render(nodes[index + 1], true, literal).startsWith(BLOCK_GAP))) return text;
    return text.endsWith(BLOCK_GAP) && next.startsWith(BLOCK_GAP)
      ? text + next.slice(BLOCK_GAP.length) : text + next;
  }, "");
}

function link(label: string, target: string | null): string {
  const href = target?.trim();
  if (!label || !href || /^(?:javascript|data|vbscript):/i.test(href)) return label;
  return `[${label.replace(/[\\[\]]/g, "\\$&")}](${href.replace(/[()\s<>]/g, char =>
    char === "(" ? "%28" : char === ")" ? "%29" : encodeURIComponent(char))})`;
}

function list(render: RenderNode, element: Element): string {
  const ordered = element.localName === "ol";
  const start = ordered ? Number(element.getAttribute("start") ?? 1) : 0;
  return BLOCK_GAP + Array.from(element.children)
    .filter(child => child.localName === "li")
    .map((item, index) => {
      const marker = ordered ? `${start + index}. ` : "- ";
      return marker + children(render, item).trim().split("\n").join("\n" + " ".repeat(marker.length));
    }).join("\n") + BLOCK_GAP;
}

const ALIGNMENT = new Map([["left", ":---"], ["center", ":-:"], ["right", "---:"]]);

function table(render: RenderNode, element: Element): string {
  const rows = Array.from(element.querySelectorAll("tr"))
    .filter(row => row.closest("table") === element)
    .map(row => Array.from(row.cells, cell => children(render, cell).trim().replace(/(?<!\\)\|/g, "\\|").replace(/\n+/g, " ")));
  const columns = rows.reduce((width, row) => Math.max(width, row.length), 0);
  if (!columns) return "";
  if (!element.querySelector("tr:first-child > th")) rows.unshift([]);
  const header = element.querySelector("tr");
  rows.splice(1, 0, Array.from({ length: columns }, (_, index) =>
    ALIGNMENT.get(header?.cells[index]?.getAttribute("align") ?? "") ?? "---"));
  return BLOCK_GAP + rows.map(row =>
    `| ${Array.from({ length: columns }, (_, index) => row[index] ?? "").join(" | ")} |`,
  ).join("\n") + BLOCK_GAP;
}

function renderSelectionNode(render: RenderNode, node: Node, lineStart: boolean, literal: boolean): string {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.textContent ?? "";
    return literal ? text.replace(/^([ ]{0,3})(#{1,6}|[0-9]{1,9}\.)(?=[ \t]|$)/gm, (marker, indent, syntax, offset) => {
      if (offset === 0 && !lineStart) return marker;
      return indent + (syntax.startsWith("#") ? "\\" + syntax : syntax.slice(0, -1) + "\\.");
    }) : text;
  }
  if (!(node instanceof Element)) return children(render, node, lineStart, literal);
  const formula = node.getAttribute("data-formula");
  if (formula !== null) return formula;
  if (node.matches("button[data-local-link-pill]")) {
    const label = node.querySelector("[data-local-link-label]");
    return label ? link(children(render, label, false, false), node.getAttribute("data-local-link-href")) : "";
  }
  if (node.matches("button, script, style, [aria-hidden='true'], [data-command-run]")) return "";
  switch (node.localName) {
    case "br": return node.closest("td, th") ? "<br>" : "\n";
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6": {
      const heading = children(render, node, false, false).trim().replace(/\n+/g, " ");
      return heading ? `${BLOCK_GAP}${"#".repeat(Number(node.localName[1]))} ${heading}${BLOCK_GAP}` : "";
    }
    case "blockquote": {
      const quote = children(render, node).trim();
      return quote ? BLOCK_GAP + quote.split("\n").map(line => line ? `> ${line}` : ">").join("\n") + BLOCK_GAP : "";
    }
    case "hr": return BLOCK_GAP + "---" + BLOCK_GAP;
    case "b":
    case "strong": return node.textContent ? `**${children(render, node, false, false)}**` : "";
    case "em":
    case "i": return node.textContent ? `*${children(render, node, false, false)}*` : "";
    case "ul":
    case "ol": return list(render, node);
    case "table": return table(render, node);
    case "pre": {
      const code = node.querySelector("code") ?? node;
      const body = (code.textContent ?? "").replace(/\n$/, "");
      const ticks = fence(body, 3);
      const classes = code.className + " " + (node.closest(".zeros-md-codeblock")?.className ?? "");
      const language = classes.match(/(?:^|\s)language-([\w+-]+)(?:\s|$)/)?.[1] ?? "";
      return `${BLOCK_GAP}${ticks}${language}\n${body}\n${ticks}${BLOCK_GAP}`;
    }
    case "code": {
      const body = node.textContent ?? "";
      const ticks = fence(body, 1);
      const pad = /^`|`$/.test(body) ? " " : "";
      return body ? `${ticks}${pad}${body}${pad}${ticks}` : "";
    }
    case "a": return link(children(render, node, false, false), node.getAttribute("href"));
    case "p":
    case "div":
    case "section": {
      const text = children(render, node);
      return text.trim() ? BLOCK_GAP + text.replace(/^\n+|\n+$/g, "") + BLOCK_GAP : text;
    }
    default: return children(render, node, lineStart, literal);
  }
}

/** Clone the selected DOM so boundary text is clipped before applying syntax. */
export function chatSelectionMarkdown(range: Range): string {
  let fragment: Node = range.cloneContents();
  let context = range.commonAncestorContainer;
  if (!(context instanceof Element) && context.parentElement) context = context.parentElement;
  const insideCell = context instanceof Element && context.closest("td, th");
  // cloneContents excludes the shared ancestor. Restore only the semantic
  // wrappers needed for selections wholly inside a formatted element.
  for (let element = context instanceof Element ? context : null;
    element;
    element = element.parentElement) {
    if (insideCell && element.matches("td, th, tr, thead, tbody, tfoot, table")) continue;
    if (!element.matches("a, b, strong, i, em, code, pre, .zeros-md-codeblock, h1, h2, h3, h4, h5, h6, blockquote, li, ul, ol, td, th, tr, thead, tbody, tfoot, table, button[data-local-link-pill], [data-local-link-label], [data-formula]")) continue;
    const wrapper = element.cloneNode(false);
    if (element.localName === "ol") {
      const start = Array.from(element.children).findIndex(child => range.intersectsNode(child));
      (wrapper as Element).setAttribute("start", String(Number(element.getAttribute("start") ?? 1) + Math.max(start, 0)));
    }
    wrapper.appendChild(fragment);
    fragment = wrapper;
  }

  return renderedMarkdown(fragment);
}

/** Rendered chat content as Markdown. */
export function renderedMarkdown(root: Node): string {
  // Whitespace lookahead can visit the same subtree as the main traversal.
  const rendered = new Map<Node, string[]>();
  function render(node: Node, lineStart = true, literal = true): string {
    const variant = Number(lineStart) + 2 * Number(literal);
    let variants = rendered.get(node);
    if (!variants) rendered.set(node, variants = []);
    return variants[variant] ??= renderSelectionNode(render, node, lineStart, literal);
  }
  return render(root).trim();
}
