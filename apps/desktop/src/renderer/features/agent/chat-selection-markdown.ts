const BLOCK_GAP = "\n\n";

function escapeText(text: string): string {
  return text.replace(/[\\`*_[\]<>]/g, "\\$&");
}

function fence(text: string, minimum: number): string {
  let length = minimum;
  for (const run of text.matchAll(/`+/g)) length = Math.max(length, run[0].length + 1);
  return "`".repeat(length);
}

function children(element: Node): string {
  return Array.from(element.childNodes, renderSelectionNode).reduce((text, next) =>
    text.endsWith(BLOCK_GAP) && next.startsWith(BLOCK_GAP) ? text + next.slice(2) : text + next, "");
}

function list(element: Element): string {
  const ordered = element.localName === "ol";
  const start = ordered ? Number(element.getAttribute("start") ?? 1) : 0;
  return BLOCK_GAP + Array.from(element.children)
    .filter(child => child.localName === "li")
    .map((item, index) => {
      const marker = ordered ? `${start + index}. ` : "- ";
      return marker + children(item).trim().split("\n").join("\n" + " ".repeat(marker.length));
    }).join("\n") + BLOCK_GAP;
}

function table(element: Element): string {
  const rows = Array.from(element.querySelectorAll("tr"))
    .filter(row => row.closest("table") === element)
    .map(row => Array.from(row.cells, cell => children(cell).trim().replace(/(?<!\\)\|/g, "\\|").replace(/\n+/g, " ")));
  const columns = rows.reduce((width, row) => Math.max(width, row.length), 0);
  if (!columns) return "";
  if (!element.querySelector("tr:first-child > th")) rows.unshift([]);
  rows.splice(1, 0, Array<string>(columns).fill("---"));
  return BLOCK_GAP + rows.map(row =>
    `| ${Array.from({ length: columns }, (_, index) => row[index] ?? "").join(" | ")} |`,
  ).join("\n") + BLOCK_GAP;
}

function renderSelectionNode(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return escapeText(node.textContent ?? "");
  if (!(node instanceof Element)) return children(node);
  if (node.matches("button, script, style, [aria-hidden='true']")) return "";
  switch (node.localName) {
    case "br": return "\n";
    case "b":
    case "strong": return node.textContent ? `**${children(node)}**` : "";
    case "em":
    case "i": return node.textContent ? `*${children(node)}*` : "";
    case "ul":
    case "ol": return list(node);
    case "table": return table(node);
    case "pre": {
      const code = node.querySelector("code") ?? node;
      const body = (code.textContent ?? "").replace(/\n$/, "");
      const ticks = fence(body, 3);
      const language = code.className.match(/(?:^|\s)language-([\w+-]+)(?:\s|$)/)?.[1] ?? "";
      return `${BLOCK_GAP}${ticks}${language}\n${body}\n${ticks}${BLOCK_GAP}`;
    }
    case "code": {
      const body = node.textContent ?? "";
      const ticks = fence(body, 1);
      const pad = /^`|`$/.test(body) ? " " : "";
      return body ? `${ticks}${pad}${body}${pad}${ticks}` : "";
    }
    case "a": {
      const label = children(node);
      const href = node.getAttribute("href")?.trim();
      return label && href && !/^(?:javascript|data|vbscript):/i.test(href)
        ? `[${label}](${href.replace(/[()\s<>]/g, char => char === "(" ? "%28" : char === ")" ? "%29" : encodeURIComponent(char))})`
        : label;
    }
    case "p":
    case "div":
    case "section": {
      const text = children(node);
      return text.trim() ? BLOCK_GAP + text.replace(/^\n+|\n+$/g, "") + BLOCK_GAP : text;
    }
    default: return children(node);
  }
}

/** Clone the selected DOM so boundary text is clipped before applying syntax. */
export function chatSelectionMarkdown(range: Range): string {
  let fragment: Node = range.cloneContents();
  let context = range.commonAncestorContainer;
  if (!(context instanceof Element) && context.parentElement) context = context.parentElement;
  // cloneContents excludes the shared ancestor. Restore only the semantic
  // wrappers needed for selections wholly inside a formatted element.
  for (let element = context instanceof Element ? context : null;
    element;
    element = element.parentElement) {
    if (!element.matches("a, b, strong, i, em, code, pre, li, ul, ol, td, th, tr, thead, tbody, table")) continue;
    const wrapper = element.cloneNode(false);
    if (element.localName === "ol") {
      const start = Array.from(element.children).findIndex(child => range.intersectsNode(child));
      (wrapper as Element).setAttribute("start", String(Number(element.getAttribute("start") ?? 1) + Math.max(start, 0)));
    }
    wrapper.appendChild(fragment);
    fragment = wrapper;
  }
  return renderSelectionNode(fragment).trim();
}
