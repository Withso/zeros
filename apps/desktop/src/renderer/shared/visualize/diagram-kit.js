/* global window, document, parent, addEventListener, XMLSerializer */
// Runs in the closed-off frame (diagram-frame.ts). Draws one diagram per
// message in the app's colours and sends the finished picture back.

const stage = document.getElementById("stage");
const face = document.getElementById("face").textContent;

// What a diagram is called when its author did not name it.
const kinds = {
  flowchart: "Flowchart", "flowchart-v2": "Flowchart", "flowchart-elk": "Flowchart", sequence: "Sequence diagram",
  class: "Class diagram", classDiagram: "Class diagram", state: "State diagram", stateDiagram: "State diagram",
  er: "Entity relationship diagram", gantt: "Gantt chart", pie: "Pie chart", mindmap: "Mind map", timeline: "Timeline",
  journey: "User journey", gitGraph: "Git graph", quadrantChart: "Quadrant chart", xychart: "Chart", kanban: "Kanban board",
};

// Labels are plain text here, so these would be printed as they are written.
const formatting = /<\/?(?:b|strong|i|em|u|s|small|big|code|sub|sup|span|font|center)(?:\s[^<>]*)?>/gi;

// Mermaid seeds its ids and hand drawing from chance. The same code must give
// the same picture each time, or a theme switch could change its shape.
function seeded(seed) {
  return () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
}

async function picture(code, variant, overrides) {
  await document.fonts.load('13px "Geist Variable"');
  const finish = globalThis.diagramTheme.configure(variant, overrides);
  Math.random = seeded(1);
  const { svg } = await window.mermaid.render("diagram", code.replace(formatting, ""));
  const drawing = globalThis.diagramTheme.parse(svg);
  stage.append(drawing);
  finish(drawing, face);
  const { width, height } = drawing.viewBox.baseVal;
  drawing.removeAttribute("style");
  drawing.setAttribute("width", width);
  drawing.setAttribute("height", height);
  const own = [...drawing.children].find(node => node.localName === "title" && node.textContent.trim())
    ?? [...drawing.children].find(node => node.localName === "desc" && node.textContent.trim());
  const name = own?.textContent.trim() ?? kinds[drawing.getAttribute("aria-roledescription")];
  return { svg: new XMLSerializer().serializeToString(drawing), width, height, name };
}

addEventListener("message", async event => {
  if (event.source !== parent) return;
  const { id, code, variant, colors } = event.data;
  let answer = null;
  try {
    answer = await picture(code, variant, colors);
  } catch {
    // Not a diagram this library can read: the app keeps showing the code.
  }
  stage.replaceChildren();
  parent.postMessage({ type: "zeros-diagram", id, ...answer }, "*");
});
parent.postMessage({ type: "zeros-diagram", ready: true }, "*");
