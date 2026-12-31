// The closed-off page that draws diagrams (diagram-kit.js). It holds only
// bundled scripts and has no network; a diagram reaches it as a message.

import { defaults, face, nonceScript } from "./html";
import diagramTheme from "./diagram-theme.js?raw";
import kit from "./diagram-kit.js?raw";

export async function diagramFrameHtml(): Promise<string> {
  const { default: library } = await import("mermaid/dist/mermaid.min.js?raw");
  const nonce = crypto.randomUUID();
  return `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'">
<style>${defaults} body{margin:0}</style><style id="face">${face}</style></head>
<body><div id="stage"></div>${nonceScript(nonce, library)}${nonceScript(nonce, diagramTheme)}${nonceScript(nonce, kit)}</body></html>`;
}
