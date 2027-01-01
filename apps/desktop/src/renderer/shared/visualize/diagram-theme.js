/* global window, document, getComputedStyle, DOMPoint */
const font = '"Geist Variable", system-ui, sans-serif';
const names = ["bg1", "bg1-raised", "bg2", "bg2-hover", "border1", "border3", "fg1", "fg2", "fg3", "accent-text",
  "green-text", "violet-text", "orange-text", "red-text", "yellow-text"];

const swatch = document.createElement("canvas");
swatch.width = swatch.height = 1;
const context = swatch.getContext("2d", { willReadFrequently: true });
const parsed = new Map();

// Canvas reads any CSS colour: red, green, blue and coverage, 0 to 255.
function channels(value) {
  let color = parsed.get(value);
  if (!color) {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = "transparent";
    context.fillStyle = value;
    context.fillRect(0, 0, 1, 1);
    color = [...context.getImageData(0, 0, 1, 1).data];
    parsed.set(value, color);
  }
  return color;
}

const hex = color => "#" + color.slice(0, 3).map(part => Math.round(part).toString(16).padStart(2, "0")).join("");
const over = (top, below, alpha) => below.map((part, index) => index < 3 ? top[index] * alpha + part * (1 - alpha) : 255);

function luminance(color) {
  const [r, g, b] = color.map(part => part / 255).map(part => part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

function appColors(variant, overrides) {
  const root = document.documentElement;
  root.dataset.theme = variant;
  for (const name of names) {
    if (overrides?.[name]) root.style.setProperty("--" + name, overrides[name]);
    else root.style.removeProperty("--" + name);
  }
  const css = getComputedStyle(root);
  return Object.fromEntries(names.map(name => [name, channels(css.getPropertyValue("--" + name).trim())]));
}

function configure(variant, overrides, ground = "bg1") {
  const colors = appColors(variant, overrides);
  colors.bg1 = colors[ground];
  const color = Object.fromEntries(Object.entries(colors).map(([name, value]) => [name, hex(value)]));
  const series = ["accent-text", "violet-text", "green-text", "orange-text", "yellow-text", "red-text", "fg3", "fg2"];
  const tint = (name, share) => hex(over(colors[name], colors.bg1, share));
  const themeVariables = {
    darkMode: variant === "dark", background: color.bg1, fontFamily: font, fontSize: "13px",
    primaryColor: color.bg2, primaryTextColor: color.fg1, primaryBorderColor: color.border3,
    secondaryColor: color.bg2, secondaryTextColor: color.fg1, secondaryBorderColor: color.border3,
    tertiaryColor: color["bg1-raised"], tertiaryTextColor: color.fg1, tertiaryBorderColor: color.border3,
    lineColor: color.fg3, signalColor: color.fg3, textColor: color.fg1, titleColor: color.fg2,
    clusterBkg: color["bg1-raised"], clusterBorder: color.border3, edgeLabelBackground: color.bg1,
    noteBkgColor: color.bg2, noteTextColor: color.fg1, noteBorderColor: color.border3,
    rowOdd: color["bg1-raised"], rowEven: color.bg2,
    activationBkgColor: color["bg2-hover"], activationBorderColor: color.border3, sequenceNumberColor: color.bg1,
    sectionBkgColor: color["bg1-raised"], altSectionBkgColor: color.bg1, sectionBkgColor2: color["bg1-raised"],
    gridColor: color.border1, taskTextClickableColor: color["accent-text"], todayLineColor: color["red-text"], vertLineColor: color["accent-text"],
    activeTaskBkgColor: tint("accent-text", 0.3), activeTaskBorderColor: color["accent-text"],
    doneTaskBkgColor: color["bg2-hover"], doneTaskBorderColor: color.border3,
    critBkgColor: tint("red-text", 0.3), critBorderColor: color["red-text"], excludeBkgColor: color.bg2,
    pieOpacity: "1", pieStrokeColor: color.bg1, pieOuterStrokeColor: color.border3,
    pieTitleTextSize: "15px", pieSectionTextSize: "13px", pieLegendTextSize: "13px",
    archEdgeColor: color.fg3, archEdgeArrowColor: color.fg3, archGroupBorderColor: color.border3,
    quadrant1Fill: color.bg2, quadrant2Fill: color["bg1-raised"], quadrant3Fill: color.bg2, quadrant4Fill: color["bg1-raised"],
    quadrantPointFill: color["accent-text"],
    xyChart: { backgroundColor: color.bg1, plotColorPalette: series.map(name => color[name]).join(","),
      titleColor: color.fg1, dataLabelColor: color.fg1, legendTextColor: color.fg1 },
  };
  for (const axis of ["xAxis", "yAxis"]) {
    for (const part of ["Title", "Label"]) themeVariables.xyChart[axis + part + "Color"] = color.fg1;
    for (const part of ["Tick", "Line"]) themeVariables.xyChart[axis + part + "Color"] = color.fg3;
  }
  for (let index = 0; index < 12; index++) {
    const name = series[index % series.length];
    themeVariables["pie" + (index + 1)] = color[name];
    // Boxes of mind maps, timelines and journeys: a tint, so text keeps its colour.
    themeVariables["cScale" + index] = tint(name, 0.22);
    themeVariables["cScalePeer" + index] = color[name];
    themeVariables["cScaleInv" + index] = color[name];
    themeVariables["cScaleLabel" + index] = color.fg1;
    themeVariables["fillType" + index] = tint(name, 0.22);
    themeVariables["actor" + index] = color[name];
    themeVariables["git" + index] = color[name];
    themeVariables["gitInv" + index] = color.bg1;
    themeVariables["gitBranchLabel" + index] = color.bg1;
  }
  const card = ground === "bg1-raised";
  if (card) {
    const mix = (a, b) => hex(over(colors[a], colors[b], 0.5));
    themeVariables.pie9 = mix("red-text", "violet-text");
    themeVariables.pie10 = mix("green-text", "accent-text");
    themeVariables.pie11 = color.fg1;
    themeVariables.pie12 = mix("yellow-text", "green-text");
  }
  window.mermaid.initialize({
    startOnLoad: false, securityLevel: "strict", htmlLabels: false, theme: "base", themeVariables, fontFamily: font,
    suppressErrorRendering: true, maxTextSize: 50_000, maxEdges: 500,
    // A diagram may not restyle itself out of the app's look, or bring HTML in.
    secure: ["secure", "securityLevel", "startOnLoad", "maxTextSize", "suppressErrorRendering", "maxEdges",
      "theme", "themeVariables", "themeCSS", "darkMode", "fontFamily", "altFontFamily", "fontSize", "htmlLabels", "look", "handDrawnSeed"],
    // Close together, so the text stays readable in a narrow chat.
    flowchart: { curve: "basis", padding: 14, rankSpacing: 25, nodeSpacing: 40 },
  });
  return (drawing, face = "") => finish(drawing, variant, colors, face, card ? 4.5 : 3);
}

/** Mends what Mermaid leaves unreadable once labels are not HTML. */
function mend(svg) {
  // It centres the label of a round mind map node only when that is HTML.
  for (const label of svg.querySelectorAll(".mindmap-node > .label[transform^='translate(0,']")) label.style.textAnchor = "middle";
  // It prints every date of a plan, also on top of each other.
  for (const axis of svg.querySelectorAll(".grid")) {
    let end = -Infinity;
    for (const label of axis.querySelectorAll(".tick text")) {
      const { left, right } = label.getBoundingClientRect();
      if (left < end + 6) label.remove();
      else end = right;
    }
  }
}

/** Text the author's colours made unreadable gets a colour that reads. */
function readable(svg, colors, minimum) {
  const inks = Object.values(colors);
  const shapes = [];
  const groundAt = ({ x, y }) => shapes.reduce((ground, { node, box, paint, alpha, inverse }) =>
    x >= box.left && x <= box.right && y >= box.top && y <= box.bottom &&
      node.isPointInFill(new DOMPoint(x, y).matrixTransform(inverse)) ? over(paint, ground, alpha) : ground, colors.bg1);
  // The circle behind the number of a message is a marker of its line.
  const disc = svg.querySelector("[id$='-sequencenumber'] circle");
  for (const node of svg.querySelectorAll("rect,circle,ellipse,polygon,path,text")) {
    if (node.closest("defs,marker,clipPath,mask,pattern,symbol")) continue;
    const style = getComputedStyle(node);
    const box = node.getBoundingClientRect();
    if (!box.width || !box.height) continue;
    if (node.localName !== "text") {
      if (style.fill === "none" || style.fill.startsWith("url") || style.visibility === "hidden") continue;
      let paint = channels(style.fill);
      let alpha = paint[3] / 255 * style.fillOpacity;
      for (let at = node; at !== svg; at = at.parentNode) alpha *= getComputedStyle(at).opacity;
      if (node.closest(".edgeLabel")) {
        // It interrupts the line under a label, so it looks like what is behind.
        paint = groundAt({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
        node.style.fill = hex(paint);
      }
      if (alpha > 0.02) shapes.push({ node, box, paint, alpha, inverse: node.getScreenCTM().inverse() });
      continue;
    }
    // A text can reach over several grounds: ask along all of it.
    const numbers = disc && node.matches(".sequenceNumber");
    const grounds = numbers ? [channels(getComputedStyle(disc).fill)] : [];
    const count = numbers ? 0 : node.getNumberOfChars();
    const matrix = node.getScreenCTM();
    for (let at = 0; at < count; at += Math.ceil(count / 24)) {
      const { x, y, width, height } = node.getExtentOfChar(at);
      grounds.push(groundAt(new DOMPoint(x + width / 2, y + height / 2).matrixTransform(matrix)));
    }
    const least = color => Math.min(...grounds.map(ground => contrast(color, ground)));
    const letters = [node, ...node.querySelectorAll("tspan")];
    const ink = channels(getComputedStyle(letters.at(-1)).fill);
    const floor = inks.some(color => hex(color) === hex(ink)) ? 4.5 : minimum;
    if (least(ink) >= floor) continue;
    let best = [colors.fg1, colors.bg1].find(color => least(color) >= 4.5)
      ?? [[255, 255, 255], [0, 0, 0]].sort((a, b) => least(b) - least(a))[0];
    if (least(best) < minimum) {
      // No colour reads on all of them, so it brings a ground of its own.
      best = colors.fg1;
      node.style.cssText += `;paint-order:stroke;stroke:${hex(colors.bg1)};stroke-width:4px;stroke-linejoin:round`;
    }
    for (const letter of letters) letter.style.setProperty("fill", hex(best), "important");
  }
}

function parse(svg) {
  // Mermaid emits xlink:href without the namespace XML requires.
  const template = document.createElement("template");
  template.innerHTML = svg;
  const drawing = template.content.querySelector("svg");
  for (const node of drawing.querySelectorAll("foreignObject")) {
    if (node.textContent.trim() && !node.closest("switch")) throw new Error("Missing text alternative");
  }
  drawing.querySelectorAll("script,foreignObject,iframe,image,animate,animateMotion,animateTransform,set").forEach(node => node.remove());
  // A link also places its box. Keep the placement without the link.
  for (const link of drawing.querySelectorAll("a")) {
    const group = document.createElementNS("http://www.w3.org/2000/svg", "g");
    for (const name of ["class", "style", "transform"]) if (link.hasAttribute(name)) group.setAttribute(name, link.getAttribute(name));
    group.append(...link.childNodes);
    link.replaceWith(group);
  }
  return drawing;
}

function finish(drawing, variant, colors, face, minimum) {
  const style = document.createElementNS("http://www.w3.org/2000/svg", "style");
  // A half see-through label would let its line run through the words, and the
  // lines of a plan would take the colour of text.
  style.textContent = face + "*{animation:none!important}.edgeLabel rect{opacity:1!important}" +
    ".grid .tick{opacity:1!important}.grid .tick line{stroke:" + hex(colors.border1) + "}" +
    // The events of a timeline are brightened, which makes a tint on white white.
    (variant === "light" ? ".eventWrapper{filter:none!important}" : "");
  if (!face) style.textContent = "@scope (#" + drawing.id + "){" + style.textContent + "}";
  drawing.prepend(style);
  mend(drawing);
  readable(drawing, colors, minimum);
}

globalThis.diagramTheme = { configure, parse };
