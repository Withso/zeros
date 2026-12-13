import type { HtmlArtifact, Visualization } from "@zeros/protocol/visualize";
import base from "../../../../../../styles/tokens/base.tokens.json";
import light from "../../../../../../styles/tokens/light.tokens.json";
import styles from "./kit.css?raw";
import kit from "./kit.js?raw";
import charts from "./charts.js?raw";
import geist from "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2?inline";
import echartsLicense from "../../../../../../node_modules/echarts/LICENSE?raw";
import echartsNotice from "../../../../../../node_modules/echarts/NOTICE?raw";
import mermaidLicense from "../../../../../../node_modules/mermaid/LICENSE?raw";

const colors = [
  "bg1", "bg1-raised", "bg2", "bg2-hover", "border1", "border3", "fg1", "fg2", "fg3",
  "accent", "accent-text", "accent-bg", "green-text", "violet-text", "orange-text", "red-text", "yellow-text",
] as const;

function palette(tokens: typeof base.tokens | typeof light.tokens) {
  return colors.map(name => {
    const { colorSpace, components } = tokens[name].$value;
    const [hue, saturation, lightness] = components;
    return `--${name}:${colorSpace}(${hue} ${saturation}% ${lightness}%);`;
  }).join("");
}

export function liveColors(root: CSSStyleDeclaration) {
  return Object.fromEntries(colors.map(name => [name, root.getPropertyValue("--" + name)]));
}

const face = '@font-face{font-family:"Geist Variable";font-weight:100 900;font-display:block;src:url(' + geist + ') format("woff2")}';
const defaults = face + ':root[data-theme="dark"]{' + palette(base.tokens) + '} :root[data-theme="light"]{' + palette(light.tokens) + '}';

export async function visualizationHtml(doc: Visualization, embedded = false, viewState: unknown = null) {
  const [chartLibrary, diagramLibrary] = await Promise.all([
    doc.blocks.some(block => block.kind === "chart") ? import("echarts/dist/echarts.min.js?raw").then(m => m.default) : "",
    doc.blocks.some(block => block.kind === "mermaid") ? import("mermaid/dist/mermaid.min.js?raw").then(m => m.default) : "",
  ]);
  // The snapshot is data. Only bundled kit code receives the execution nonce.
  const nonce = crypto.randomUUID();
  const script = (source: string) => source && '<script nonce="' + nonce + '">' + source.replace(/<\/script/gi, "<\\/script") + '</script>';
  const snapshot = JSON.stringify(doc).replaceAll("<", "\\u003c");
  const view = JSON.stringify(viewState).replaceAll("<", "\\u003c");
  const notices = [chartLibrary && echartsLicense, chartLibrary && echartsNotice, diagramLibrary && mermaidLicense]
    .filter(Boolean).join("\n").replaceAll("&", "&amp;").replaceAll("<", "&lt;");
  return `<!doctype html>
<html lang="en"${embedded ? ' data-embedded' : ''}><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Zeros visualization</title><style>${defaults}\n${styles}</style></head>
<body><main><header><div id="intro"></div><nav aria-label="Views"></nav></header><section id="controls"></section><div id="shell"><aside></aside><article></article></div><footer></footer></main>
<script type="application/json" id="snapshot">${snapshot}</script>
<script type="application/json" id="view">${view}</script>
<pre hidden>${notices}</pre>
${script(chartLibrary)}${script(diagramLibrary)}${script(chartLibrary ? charts : "")}${script(kit)}</body></html>`;
}

// An artifact owns its design: nothing here passes Zeros appearance to it.
// The policy keeps agent-authored script offline, in the card and once saved.
export function htmlArtifactHtml(doc: HtmlArtifact, embedded = false) {
  const runtime = `addEventListener("keydown",event=>{if(event.key==="Escape")parent.postMessage({type:"zeros-visualization-close"},"*")});`;
  const source = doc.html.replace(/^\s*<!doctype[^>]*>/i, "");
  return `<!doctype html>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
${embedded ? `<script>${runtime}</script>\n` : ""}${source}`;
}
