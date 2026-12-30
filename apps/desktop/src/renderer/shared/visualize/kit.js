/* global window, document, matchMedia, getComputedStyle, DOMParser, ResizeObserver, requestAnimationFrame */
const doc = JSON.parse(document.getElementById("snapshot").textContent);
document.title = doc.title;
const root = document.documentElement;
const intro = document.getElementById("intro");
const nav = document.querySelector("nav");
const controls = document.getElementById("controls");
const shell = document.getElementById("shell");
const aside = document.querySelector("aside");
const article = document.querySelector("article");
const system = matchMedia("(prefers-color-scheme: dark)");
const sliders = doc.controls ?? [];
const columns = [...doc.columns, ...sliders.map(slider => slider.output)];
const filterColumn = doc.columns.indexOf(doc.filter);
const filters = [...new Set(doc.rows.map(row => row[filterColumn]))];
const modes = doc.rows.length ? ["Overview", "Data", "Source"] : ["Overview", "Source"];
const plots = new Map();
const kept = new Map();
const state = {
  mode: "Overview", filter: -1, values: sliders.map(s => s.value), sort: -1, descending: false,
  types: {}, tabs: {}, query: "", pick: null,
};
Object.assign(state, JSON.parse(document.getElementById("view").textContent));
root.dataset.layout = doc.layout ?? "report";
let theme;
let colors;
let updaters = [];
let pickers = [];
let renderId = 0;

function element(parent, tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  parent.append(node);
  return node;
}

function shape(parent, tag, attributes = {}) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  parent.append(node);
  return node;
}

function button(parent, text, action, className) {
  const node = element(parent, "button", text, className);
  node.type = "button";
  node.onclick = action;
  return node;
}

function select(parent, label, options, active, change) {
  const node = element(parent, "select");
  node.setAttribute("aria-label", label);
  for (const value of options) element(node, "option", value);
  node.selectedIndex = active;
  node.onchange = () => change(node.selectedIndex);
  return node;
}

// Segmented choice. The pressed state is the single source for styling and assistive tech.
function segmented(parent, label, options, active, change) {
  const group = element(parent, "div", undefined, "switch");
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", label);
  const mark = index => Array.from(group.children).forEach((item, i) => item.setAttribute("aria-pressed", String(i === index)));
  options.forEach((name, index) => button(group, name, () => {
    mark(index);
    change(index);
  }));
  mark(active);
  return group;
}

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
function format(value) {
  return typeof value === "number" ? number.format(Math.abs(value) >= 100 ? Math.round(value) : value) : value ?? "—";
}

// Authored text is never parsed as HTML. Only bold and code spans are recognized.
function rich(parent, text) {
  for (const part of String(text).split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/)) {
    if (part.startsWith("**") && part.length > 4) element(parent, "strong", part.slice(2, -2));
    else if (part.startsWith("`") && part.length > 2) element(parent, "code", part.slice(1, -1));
    else if (part) parent.append(part);
  }
  return parent;
}

function measure(values, method) {
  const present = values.filter(v => v !== null);
  if (method === "count") return present.length;
  if (!present.length) return null;
  if (method === "last") return present.at(-1);
  if (method === "min") return Math.min(...present);
  if (method === "max") return Math.max(...present);
  const sum = present.reduce((a, b) => a + b, 0);
  return method === "mean" ? sum / present.length : sum;
}

function currentRows() {
  const rows = state.filter < 0 ? doc.rows : doc.rows.filter(row => row[filterColumn] === filters[state.filter]);
  return rows.map(source => {
    const row = source.slice();
    sliders.forEach((slider, i) => {
      const a = row[columns.indexOf(slider.input)];
      const b = state.values[i];
      const value = { add: a + b, subtract: a - b, multiply: a * b, divide: a / b, percent: a * (1 + b / 100) }[slider.operation];
      row.push(a !== null && Number.isFinite(value) ? value : null);
    });
    return row;
  });
}

function picked(row) {
  const pick = state.pick;
  return !!pick && [pick.column, pick.also].some(name => name && String(row[columns.indexOf(name)]) === pick.value);
}

function choose(pick) {
  state.pick = pick && state.pick && state.pick.column === pick.column && state.pick.value === pick.value ? null : pick;
  for (const refresh of pickers) refresh();
  notify();
}

function card(parent, title, meta) {
  const section = element(parent, "section", undefined, "card");
  const head = element(section, "div", undefined, "head");
  if (title) element(head, "h2", title);
  if (meta) element(head, "small", meta);
  const tools = element(head, "div", undefined, "tools");
  return { section, head, tools };
}

function spark(parent, samples) {
  const low = Math.min(...samples);
  const span = Math.max(...samples) - low;
  const points = samples.map((sample, i) => [i * 120 / (samples.length - 1), span ? 30 - (sample - low) * 26 / span : 17]);
  const line = points.map((point, i) => (i ? "L" : "M") + point[0].toFixed(1) + " " + point[1].toFixed(1)).join("");
  const svg = shape(parent, "svg", { viewBox: "0 0 120 34", preserveAspectRatio: "none", class: "spark", "aria-hidden": "true" });
  shape(svg, "path", { d: line + "L120 34L0 34Z", class: "fill" });
  shape(svg, "path", { d: line, class: "line", "vector-effect": "non-scaling-stroke" });
}

function metrics(parent, block) {
  const period = Math.max(0, columns.indexOf(doc.blocks.find(item => item.kind === "chart" && item.chart !== "scatter")?.x));
  const strip = element(parent, "div", undefined, "metrics");
  block.items.forEach((item, index) => {
    const metric = element(strip, "div", undefined, "metric");
    metric.dataset.tone = item.tone ?? ["accent", "violet", "green", "orange", "yellow", "red"][index];
    element(metric, "span", item.label ?? item.column, "label");
    const value = element(metric, "strong");
    const detail = element(metric, "small", item.detail);
    const chart = element(metric, "div");
    const fill = rows => {
      const values = item.column ? rows.map(row => row[columns.indexOf(item.column)]) : [];
      // Rows may repeat a period once per category, so trends are read per period.
      const periods = new Map();
      rows.forEach((row, i) => periods.set(row[period], [...periods.get(row[period]) ?? [], values[i]]));
      const names = [...periods.keys()];
      const trend = item.column === columns[period] ? values : [...periods.values()].map(part => measure(part, item.aggregate === "mean" ? "mean" : "sum"));
      const first = trend.find(Number.isFinite);
      const last = trend.findLast(Number.isFinite);
      const change = item.aggregate === "change";
      const total = !item.column ? item.value : change ? (first ? (last - first) / Math.abs(first) * 100 : null)
        : item.aggregate === "last" ? last ?? null : measure(values, item.aggregate);
      value.textContent = (change && total > 0 ? "+" : "") +
        (typeof total === "number" && Math.abs(total) >= 1e6 ? compact.format(total) : format(total)) + (change && total !== null ? "%" : "");
      if (item.unit && total !== null && !change) element(value, "span", item.unit);
      if (!item.column) return;
      detail.textContent = item.detail ?? (change ? names[0] + " to " + names.at(-1) : item.aggregate === "last" ? "Latest · " + names.at(-1)
        : { sum: "Total", mean: "Average", min: "Lowest", max: "Highest", count: "Count" }[item.aggregate] +
          " of " + values.length + (values.length === 1 ? " row" : " rows"));
      chart.replaceChildren();
      const samples = trend.filter(Number.isFinite);
      if (samples.length > 2 && item.aggregate !== "count") spark(chart, samples);
    };
    updaters.push(fill);
  });
}

function table(parent, block = {}) {
  const { section, head, tools } = card(parent, block.title ?? "Data");
  const count = element(head, "small");
  head.insertBefore(count, tools);
  const shown = (block.columns ?? columns).map(name => columns.indexOf(name));
  const search = element(tools, "input");
  Object.assign(search, { type: "search", placeholder: "Search", value: state.query });
  search.setAttribute("aria-label", "Search rows");
  const scroll = element(section, "div", undefined, "scroll");
  const grid = element(scroll, "table");
  const headRow = grid.createTHead().insertRow();
  const body = grid.createTBody();
  const collator = new Intl.Collator(undefined, { numeric: true });
  const pickColumn = doc.blocks.find(item => item.kind === "chart" && !["histogram", "radar"].includes(item.chart));
  let rows = [];
  const fill = () => {
    const numeric = shown.map(i => rows.every(row => typeof row[i] !== "string"));
    const query = state.query.trim().toLowerCase();
    const sorted = query ? rows.filter(row => shown.some(i => String(row[i] ?? "").toLowerCase().includes(query))) : rows.slice();
    const index = shown.includes(state.sort) ? state.sort : -1;
    if (index >= 0) sorted.sort((a, b) => {
      const diff = numeric[shown.indexOf(index)] ? a[index] - b[index] : collator.compare(a[index], b[index]);
      return state.descending ? -diff : diff;
    });
    search.hidden = rows.length < 9 && !query;
    count.textContent = sorted.length + (sorted.length === 1 ? " row" : " rows");
    body.replaceChildren();
    for (const row of sorted) {
      const tr = body.insertRow();
      if (picked(row)) tr.className = "picked";
      if (pickColumn) tr.onclick = () => choose({ column: pickColumn.x, also: pickColumn.group, value: String(row[columns.indexOf(pickColumn.x)]) });
      shown.forEach((i, position) => element(tr, "td", format(row[i]), numeric[position] ? "numeric" : row[i] === null ? "empty" : ""));
    }
    if (!sorted.length) element(body.insertRow(), "td", query ? "No rows match the search." : "No rows for this filter.", "empty").colSpan = shown.length;
    Array.from(headRow.cells).forEach((cell, position) => {
      const active = shown[position] === index;
      cell.className = numeric[position] ? "numeric" : "";
      cell.setAttribute("aria-sort", !active ? "none" : state.descending ? "descending" : "ascending");
      cell.firstChild.dataset.sort = !active ? "" : state.descending ? "↓" : "↑";
    });
  };
  shown.forEach(i => {
    const th = element(headRow, "th");
    button(th, columns[i], () => {
      state.descending = state.sort === i && !state.descending;
      state.sort = i;
      fill();
      notify();
    });
  });
  search.oninput = () => {
    state.query = search.value;
    fill();
    notify();
  };
  updaters.push(next => {
    rows = next;
    fill();
  });
  pickers.push(fill);
}

const resize = new ResizeObserver(entries => {
  for (const entry of entries) plots.get(entry.target)?.resize();
});

function chart(parent, block, index) {
  const { section, tools } = card(parent, block.title, block.unit);
  const plot = element(section, "div", undefined, "plot");
  const detail = element(section, "div", undefined, "detail");
  detail.setAttribute("aria-live", "polite");
  const instance = window.echarts.init(plot);
  plots.set(plot, instance);
  resize.observe(plot);
  const types = ["line", "area", "bar", "stacked"];
  let rows = [];
  let fresh = true;
  const kind = () => state.types[index] || block.chart;
  const draw = () => {
    instance.setOption(window.chartOptions({ ...block, chart: kind() }, rows, columns, colors, theme, format), { notMerge: fresh, replaceMerge: ["series"] });
    fresh = false;
    mark();
  };
  const mark = () => {
    detail.replaceChildren();
    instance.dispatchAction({ type: "downplay" });
    const matches = rows.filter(picked);
    const position = block.chart === "scatter" ? rows.findIndex(picked)
      : [...new Set(rows.map(row => String(row[columns.indexOf(block.x)])))].indexOf(state.pick?.value);
    if (!matches.length || block.chart === "histogram") return;
    instance.dispatchAction(["graph", "sankey", "pie", "donut", "funnel", "treemap"].includes(block.chart)
      ? { type: "highlight", name: state.pick.value } : { type: "highlight", dataIndex: position });
    element(detail, "strong", state.pick.value);
    const names = [...new Set([block.x, block.group, ...block.y].filter(Boolean))];
    for (const name of names.slice(matches.length > 1 ? 2 : 1)) {
      const values = matches.map(row => row[columns.indexOf(name)]);
      const total = values.every(Number.isFinite) ? measure(values, "sum") : [...new Set(values)].slice(0, 3).join(", ");
      const chip = element(detail, "span", name + " ");
      element(chip, "b", format(total));
    }
    if (matches.length > 1) element(detail, "span", matches.length + " rows");
    button(detail, "Clear", () => choose(null), "quiet");
  };
  if (types.includes(block.chart)) {
    if (block.y.length === 1 && !block.group) types.pop();
    segmented(tools, "Chart type", types.map(type => type[0].toUpperCase() + type.slice(1)), types.indexOf(kind()), i => {
      state.types[index] = types[i];
      fresh = true;
      draw();
      notify();
    });
  }
  instance.on("click", event => {
    if (block.chart === "histogram" || block.chart === "radar" || event.dataType === "edge") return;
    const row = rows[event.dataIndex];
    const named = ["graph", "sankey", "pie", "donut", "funnel", "treemap"].includes(block.chart);
    // Category charts total repeated x values, so a point's index is not a row index.
    const value = named || block.chart !== "scatter" && block.chart !== "heatmap" ? event.name : row && String(row[columns.indexOf(block.x)]);
    if (value) choose({ column: block.x, also: ["graph", "sankey"].includes(block.chart) ? block.group : undefined, value });
  });
  updaters.push(next => {
    rows = next;
    draw();
  });
  pickers.push(mark);
}

async function diagram(parent, block, id) {
  parent.setAttribute("aria-busy", "true");
  const { section, tools } = card(parent, block.title ?? "Diagram");
  const scroll = element(section, "div", undefined, "scroll diagram");
  const info = element(section, "div", undefined, "detail");
  info.setAttribute("aria-live", "polite");
  const source = element(section, "pre", block.source);
  source.hidden = true;
  try {
    const { svg } = await window.mermaid.render(id, block.source);
    const parsed = new DOMParser().parseFromString(svg, "image/svg+xml");
    const drawing = parsed.documentElement;
    if (drawing.localName !== "svg") throw new Error("Invalid diagram");
    drawing.querySelectorAll("script,foreignObject,iframe,image").forEach(node => node.remove());
    drawing.querySelectorAll("a").forEach(node => node.replaceWith(...node.childNodes));
    scroll.append(document.importNode(drawing, true));
    const view = scroll.querySelector("svg");
    const natural = parseFloat(view.style.maxWidth) || view.viewBox.baseVal.width;
    let zoom = 1;
    const scale = value => {
      zoom = Math.min(4, Math.max(0.4, value));
      view.style.maxWidth = "none";
      view.style.width = natural * zoom + "px";
    };
    view.style.maxWidth = "100%";
    view.style.width = natural + "px";
    button(tools, "−", () => scale(zoom / 1.25)).setAttribute("aria-label", "Zoom out");
    button(tools, "Fit", () => {
      zoom = 1;
      view.style.maxWidth = "100%";
      view.style.width = natural + "px";
    });
    button(tools, "+", () => scale(zoom * 1.25)).setAttribute("aria-label", "Zoom in");
    for (const node of view.querySelectorAll(".node")) {
      node.setAttribute("role", "button");
      node.setAttribute("tabindex", "0");
      const pick = () => {
        view.querySelectorAll(".node").forEach(n => n.setAttribute("aria-pressed", String(n === node)));
        const name = node.textContent.trim();
        info.replaceChildren();
        element(info, "strong", name);
        block.source.split("\n").filter(line => name && line.includes(name)).slice(0, 4).forEach(line => element(info, "span", line.trim()));
      };
      node.onclick = pick;
      node.onkeydown = event => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          pick();
        }
      };
    }
  } catch {
    scroll.remove();
    info.textContent = "Could not draw this diagram. Check the Mermaid source.";
    source.hidden = false;
  }
  button(tools, "Source", () => { source.hidden = !source.hidden; });
  parent.removeAttribute("aria-busy");
  if (parent.isConnected) notify();
}

// Layered placement: rank by longest path, order by neighbour position, then centre each rank.
function arrange(items, links, down, level, lane = 56) {
  const ids = items.map(item => item.id);
  const size = new Map(items.map(item => [item.id, item]));
  const out = new Map(ids.map(id => [id, []]));
  const into = new Map(ids.map(id => [id, []]));
  for (const [from, to] of links) {
    if (from === to || out.get(from).includes(to)) continue;
    out.get(from).push(to);
    into.get(to).push(from);
  }
  const rank = new Map();
  const waiting = new Map(ids.map(id => [id, into.get(id).length]));
  const pending = new Set(ids);
  while (pending.size) {
    // A cycle leaves no free node. Releasing the least blocked one keeps the rest ordered.
    const next = [...pending].find(id => !waiting.get(id)) ?? [...pending].sort((a, b) => waiting.get(a) - waiting.get(b))[0];
    pending.delete(next);
    if (!rank.has(next)) rank.set(next, 0);
    for (const target of out.get(next)) {
      if (!pending.has(target)) continue;
      rank.set(target, Math.max(rank.get(target) ?? 0, rank.get(next) + 1));
      waiting.set(target, waiting.get(target) - 1);
    }
  }
  const layers = [];
  for (const id of ids) (layers[rank.get(id)] ??= []).push(id);
  const order = new Map();
  const index = () => layers.forEach(layer => layer.forEach((id, i) => order.set(id, i)));
  index();
  const sweep = (layer, near) => {
    const weight = new Map(layer.map(id => {
      const around = near(id).filter(other => rank.get(other) !== rank.get(id));
      return [id, around.length ? around.reduce((sum, other) => sum + order.get(other), 0) / around.length : order.get(id)];
    }));
    layer.sort((a, b) => weight.get(a) - weight.get(b));
    index();
  };
  for (let pass = 0; pass < 4; pass++) {
    layers.forEach(layer => sweep(layer, id => into.get(id)));
    layers.toReversed().forEach(layer => sweep(layer, id => out.get(id)));
  }
  const along = item => down ? item.w : item.h;
  const across = item => down ? item.h : item.w;
  const gap = 28;
  const centre = new Map();
  const place = (layer, wanted) => {
    let edge = -Infinity;
    for (const id of layer) {
      const half = along(size.get(id)) / 2;
      const value = Math.max(wanted(id), edge + half);
      centre.set(id, value);
      edge = value + half + gap;
    }
    const shift = layer.reduce((sum, id) => sum + wanted(id) - centre.get(id), 0) / layer.length;
    layer.forEach(id => centre.set(id, centre.get(id) + shift));
  };
  const mean = (id, near) => {
    const around = near.filter(other => centre.has(other));
    return around.length ? around.reduce((sum, other) => sum + centre.get(other), 0) / around.length : centre.get(id) ?? 0;
  };
  layers.forEach(layer => place(layer, id => mean(id, into.get(id))));
  layers.toReversed().forEach(layer => place(layer, id => mean(id, out.get(id))));
  layers.forEach(layer => place(layer, id => mean(id, [...into.get(id), ...out.get(id)])));
  const low = Math.min(...ids.map(id => centre.get(id) - along(size.get(id)) / 2));
  const positions = new Map();
  let depth = 0;
  let breadth = 0;
  for (const layer of layers) {
    const thick = Math.max(...layer.map(id => across(size.get(id))));
    for (const id of layer) {
      const item = size.get(id);
      const start = centre.get(id) - along(item) / 2 - low;
      const offset = depth + (level ? 0 : (thick - across(item)) / 2);
      positions.set(id, down ? { x: start, y: offset } : { x: offset, y: start });
      breadth = Math.max(breadth, start + along(item));
    }
    depth += thick + lane;
  }
  depth -= lane;
  return { positions, width: down ? breadth : depth, height: down ? depth : breadth };
}

function canvas(parent, block) {
  const { section } = card(parent, block.title);
  section.classList.add("flow");
  let down = block.direction !== "right";
  const nodes = new Map((block.nodes ?? []).map(node => [node.id, { ...node }]));
  const edges = block.edges ?? [];
  for (const [from, to] of edges) for (const id of [from, to]) if (!nodes.has(id)) nodes.set(id, { id });
  for (const node of nodes.values()) {
    node.label ??= node.id;
    const room = node.badge ? 12 : 21;
    const lines = Math.min(2, Math.ceil(node.label.length / room));
    const extra = node.detail ? Math.min(2, Math.ceil(node.detail.length / 27)) : 0;
    const longest = Math.max(Math.min(node.label.length, room) + (node.badge ? node.badge.length + 4 : 0), node.detail ? Math.min(node.detail.length, 27) * 0.82 : 0);
    Object.assign(node, { w: Math.max(96, Math.min(184, Math.round(30 + longest * 7.4))), h: 24 + lines * 18 + extra * 16 + (extra ? 2 : 0) });
  }
  const groups = [...new Set([...nodes.values()].map(node => node.group).filter(Boolean))];
  const owner = id => nodes.get(id).group ? "group " + nodes.get(id).group : id;
  const loose = [...nodes.values()].filter(node => !node.group);
  const plan = () => {
  // Sideways edges carry their label in the gap between ranks.
  const lane = down ? 56 : Math.max(56, ...edges.map(edge => edge[2] ? 44 + edge[2].length * 6.5 : 0));
  const frames = groups.map(name => {
    const members = [...nodes.values()].filter(node => node.group === name);
    const inner = arrange(members, edges.filter(([from, to]) => nodes.get(from).group === name && nodes.get(to).group === name), down, false, lane);
    return { id: "group " + name, name, members, inner, w: inner.width + 32, h: inner.height + 56 };
  });
  const outer = arrange([...frames, ...loose], edges.map(([from, to]) => [owner(from), owner(to)]), down, frames.length > 0, lane + (frames.length ? 16 : 0));
  for (const frame of frames) {
    Object.assign(frame, outer.positions.get(frame.id));
    for (const node of frame.members) {
      const spot = frame.inner.positions.get(node.id);
      Object.assign(node, { x: frame.x + 16 + spot.x, y: frame.y + 40 + spot.y });
    }
  }
  for (const node of loose) Object.assign(node, outer.positions.get(node.id));
    return { frames, outer };
  };
  const tallest = root.dataset.layout === "focus" ? 760 : 520;
  const room = section.clientWidth - 32;
  const scaleOf = size => Math.min(1, room / size.width, (tallest - 72) / size.height);
  let { frames, outer } = plan();
  // direction is a preference: a graph that would shrink to unreadable text is turned to fit the card.
  if (room > 0 && scaleOf(outer) < 0.7) {
    const before = scaleOf(outer);
    down = !down;
    const turned = plan();
    if (scaleOf(turned.outer) > before + 0.1) ({ frames, outer } = turned);
    else {
      down = !down;
      ({ frames, outer } = plan());
    }
  }

  const view = element(section, "div", undefined, "canvas");
  const stage = element(view, "div", undefined, "stage");
  const tools = element(view, "div", undefined, "tools");
  tools.onpointerdown = event => event.stopPropagation();
  stage.style.width = outer.width + "px";
  stage.style.height = outer.height + "px";
  const boxes = frames.map(frame => {
    const box = element(stage, "div", undefined, "frame");
    element(box, "span", frame.name);
    return box;
  });
  const wires = shape(stage, "svg", { class: "wires", "aria-hidden": "true" });
  const notes = element(stage, "div");
  const inspect = element(section, "div", undefined, "detail");
  inspect.setAttribute("aria-live", "polite");
  let selected = null;
  let zoom = 1;
  let origin = { x: 0, y: 0 };

  const port = (a, b, slot, total) => {
    const dx = b.x + b.w / 2 - a.x - a.w / 2;
    const dy = b.y + b.h / 2 - a.y - a.h / 2;
    const vertical = down ? Math.abs(dy) > (a.h + b.h) / 2 : Math.abs(dx) <= (a.w + b.w) / 2;
    const spread = (slot - (total - 1) / 2) * Math.min(16, (vertical ? a.w : a.h) / (total + 1));
    return vertical
      ? { x: a.x + a.w / 2 + spread, y: dy > 0 ? a.y + a.h : a.y, nx: 0, ny: Math.sign(dy) || 1 }
      : { x: dx > 0 ? a.x + a.w : a.x, y: a.y + a.h / 2 + spread, nx: Math.sign(dx) || 1, ny: 0 };
  };
  const draw = () => {
    frames.forEach((frame, i) => {
      const left = Math.min(...frame.members.map(node => node.x)) - 16;
      const top = Math.min(...frame.members.map(node => node.y)) - 40;
      const right = Math.max(...frame.members.map(node => node.x + node.w)) + 16;
      const bottom = Math.max(...frame.members.map(node => node.y + node.h)) + 16;
      Object.assign(boxes[i].style, { left: left + "px", top: top + "px", width: right - left + "px", height: bottom - top + "px" });
    });
    wires.replaceChildren();
    notes.replaceChildren();
    const leaving = new Map();
    const arriving = new Map();
    const fan = (map, id) => map.set(id, (map.get(id) ?? 0) + 1).get(id) - 1;
    const count = (position, id) => edges.filter(edge => edge[position] === id).length;
    for (const [from, to, text] of edges) {
      const a = nodes.get(from);
      const b = nodes.get(to);
      const start = port(a, b, fan(leaving, from), count(0, from));
      const end = port(b, a, fan(arriving, to), count(1, to));
      const reach = Math.max(24, Math.hypot(end.x - start.x, end.y - start.y) * 0.4);
      const tip = { x: end.x + end.nx * 5, y: end.y + end.ny * 5 };
      const path = shape(wires, "path", {
        d: "M" + start.x + " " + start.y + "C" + (start.x + start.nx * reach) + " " + (start.y + start.ny * reach) + " " +
          (tip.x + end.nx * reach) + " " + (tip.y + end.ny * reach) + " " + tip.x + " " + tip.y,
      });
      const head = shape(wires, "path", {
        class: "tip",
        d: "M" + end.x + " " + end.y + "l" + (end.nx * 7 + end.ny * 4) + " " + (end.ny * 7 + end.nx * 4) +
          "l" + (-end.ny * 8) + " " + (-end.nx * 8) + "Z",
      });
      const live = selected && (from === selected || to === selected);
      for (const part of [path, head]) if (selected) part.setAttribute("class", (part.getAttribute("class") ?? "") + (live ? " live" : " dim"));
      if (!text) continue;
      const note = element(notes, "span", text, "note" + (selected && !live ? " dim" : ""));
      note.style.left = (start.x + tip.x) / 2 + "px";
      note.style.top = (start.y + tip.y) / 2 + "px";
    }
  };
  const move = () => {
    stage.style.transform = "translate(" + origin.x + "px," + origin.y + "px) scale(" + zoom + ")";
  };
  const fit = () => {
    const width = view.clientWidth || outer.width;
    // A narrow view shrinks the graph, so its height follows the fitted size.
    view.style.minHeight = Math.max(200, Math.min(tallest, outer.height * Math.min(1, (width - 32) / outer.width) + 72)) + "px";
    const height = view.clientHeight || outer.height;
    zoom = Math.min(1, (width - 32) / outer.width, (height - 32) / outer.height);
    origin = { x: (width - outer.width * zoom) / 2, y: (height - outer.height * zoom) / 2 };
    move();
  };
  const scale = factor => {
    const next = Math.min(2.5, Math.max(0.2, zoom * factor));
    const x = view.clientWidth / 2;
    const y = view.clientHeight / 2;
    origin = { x: x - (x - origin.x) * next / zoom, y: y - (y - origin.y) * next / zoom };
    zoom = next;
    move();
  };
  const pick = id => {
    selected = selected === id ? null : id;
    stage.classList.toggle("focused", !!selected);
    const near = new Set(edges.flatMap(([from, to]) => from === selected ? [to] : to === selected ? [from] : []));
    for (const [key, node] of nodes) {
      node.button.setAttribute("aria-pressed", String(key === selected));
      node.button.classList.toggle("near", near.has(key));
    }
    draw();
    inspect.replaceChildren();
    if (!selected) return notify();
    const node = nodes.get(selected);
    element(inspect, "strong", node.label);
    if (node.detail) element(inspect, "span", node.detail);
    for (const [from, to, text] of edges) {
      if (from !== selected && to !== selected) continue;
      const other = nodes.get(from === selected ? to : from);
      button(inspect, (from === selected ? "→ " : "← ") + other.label + (text ? " · " + text : ""), () => pick(other.id), "quiet");
    }
    const match = filters.findIndex(value => [node.label, node.id].includes(String(value)));
    if (match >= 0 && match !== state.filter) {
      state.filter = match;
      buildControls();
      update();
    } else notify();
  };
  for (const node of nodes.values()) {
    const item = button(stage, undefined, undefined, "box");
    node.button = item;
    if (node.tone) item.dataset.tone = node.tone;
    const top = element(item, "span", undefined, "name");
    element(top, "b", node.label);
    if (node.badge) element(top, "em", node.badge);
    if (node.detail) element(item, "small", node.detail);
    const put = () => Object.assign(item.style, { left: node.x + "px", top: node.y + "px", width: node.w + "px", height: node.h + "px" });
    put();
    let grab = null;
    item.onpointerdown = event => {
      grab = { x: event.clientX, y: event.clientY, left: node.x, top: node.y, moved: false };
      item.setPointerCapture?.(event.pointerId);
      event.stopPropagation();
    };
    item.onpointermove = event => {
      if (!grab) return;
      const dx = (event.clientX - grab.x) / zoom;
      const dy = (event.clientY - grab.y) / zoom;
      if (!grab.moved && Math.hypot(dx, dy) < 4) return;
      grab.moved = true;
      Object.assign(node, { x: grab.left + dx, y: grab.top + dy });
      put();
      draw();
    };
    item.onpointerup = () => {
      if (grab && !grab.moved) pick(node.id);
      grab = null;
    };
    item.onpointercancel = () => { grab = null; };
    item.onkeydown = event => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      pick(node.id);
    };
  }
  let pan = null;
  view.onpointerdown = event => {
    pan = { x: event.clientX - origin.x, y: event.clientY - origin.y };
    view.setPointerCapture?.(event.pointerId);
  };
  view.onpointermove = event => {
    if (!pan) return;
    origin = { x: event.clientX - pan.x, y: event.clientY - pan.y };
    move();
  };
  view.onpointerup = view.onpointercancel = () => { pan = null; };
  // Plain scrolling stays with the page. Pinch and Ctrl or Command with the wheel zoom the canvas.
  view.addEventListener("wheel", event => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    scale(event.deltaY < 0 ? 1.1 : 1 / 1.1);
  }, { passive: false });
  button(tools, "−", () => scale(1 / 1.25)).setAttribute("aria-label", "Zoom out");
  button(tools, "Fit", fit);
  button(tools, "+", () => scale(1.25)).setAttribute("aria-label", "Zoom in");
  draw();
  fit();
  new ResizeObserver(fit).observe(view);
}

function entries(parent, block) {
  const { section } = card(parent, block.title);
  const list = element(section, "ul", undefined, block.kind);
  for (const item of block.items) {
    const row = element(list, "li");
    row.dataset.tone = item.tone ?? (block.kind === "timeline" ? "accent" : "");
    if (item.active) row.setAttribute("aria-current", "true");
    const body = element(row, "div");
    element(body, "b", item.label);
    if (item.detail) element(body, "small", item.detail);
    if (item.badge) element(row, "em", item.badge);
    if (item.value) element(row, "strong", item.value);
    if (item.time) element(row, "time", item.time);
  }
}

function properties(parent, block) {
  const { section } = card(parent, block.title);
  const list = element(section, "dl");
  for (const [name, value] of block.items) {
    element(list, "dt", name);
    element(list, "dd", format(value));
  }
}

function progress(parent, block) {
  const { section } = card(parent, block.title);
  for (const item of block.items) {
    const row = element(section, "div", undefined, "meter");
    row.dataset.tone = item.tone ?? "accent";
    element(row, "span", item.label);
    element(row, "b", format(item.value) + (item.max ? " / " + format(item.max) : ""));
    const track = element(row, "i");
    track.style.setProperty("--fill", Math.min(100, item.value / (item.max ?? 100) * 100) + "%");
    track.setAttribute("role", "img");
    track.setAttribute("aria-label", item.label + " " + format(item.value));
  }
}

function prose(parent, block) {
  const section = element(parent, "section", undefined, block.kind === "callout" ? "callout" : "prose");
  if (block.kind === "callout") section.dataset.tone = block.tone ?? "accent";
  if (block.title) element(section, "h2", block.title);
  for (const paragraph of block.text.split(/\n{2,}/)) rich(element(section, "p"), paragraph);
}

function code(parent, block) {
  const { section } = card(parent, block.title);
  element(section, "pre", block.text);
}

function draw(parent, block, index) {
  try {
    if (block.kind === "mermaid" || block.kind === "canvas") {
      if (!kept.has(index)) {
        const holder = element(parent, "div", undefined, "keep");
        kept.set(index, holder);
        if (block.kind === "canvas") canvas(holder, block);
        else void diagram(holder, block, "diagram-" + ++renderId + "-" + index);
      } else parent.append(kept.get(index));
      return;
    }
    const kinds = { text: prose, callout: prose, metrics, chart, table, timeline: entries, list: entries, properties, progress, code };
    kinds[block.kind](parent, block, index);
  } catch {
    element(parent, "p", "Unable to display " + (block.title ?? block.kind) + ". Check the data and source.", "error");
  }
}

function notify() {
  if (!theme || !root.hasAttribute("data-embedded") || document.querySelector('.keep[aria-busy="true"]')) return;
  window.parent.postMessage({ type: "zeros-visualization", state, height: document.querySelector("main").offsetHeight }, "*");
}

function update() {
  const rows = currentRows();
  for (const refresh of updaters) refresh(rows);
  notify();
}

function build() {
  resize.disconnect();
  for (const instance of plots.values()) instance.dispose();
  plots.clear();
  updaters = [];
  pickers = [];
  article.replaceChildren();
  aside.replaceChildren();
  nav.querySelectorAll("button").forEach(b => b.setAttribute("aria-pressed", String(b.textContent === state.mode)));
  controls.hidden = state.mode === "Source";
  const side = state.mode === "Overview" && doc.blocks.some(block => block.area === "side");
  shell.classList.toggle("split", side);
  aside.hidden = !side;
  if (state.mode === "Source") code(article, { title: "Document", text: JSON.stringify(doc, null, 2) });
  else if (state.mode === "Data") table(article, { title: "All rows" });
  else {
    if (doc.insight) rich(element(article, "p", undefined, "insight"), doc.insight);
    const wide = { full: "", half: "half", third: "third", "two-thirds": "wide" };
    let strip = null;
    doc.blocks.forEach((block, index) => {
      const parent = block.area === "side" ? aside : article;
      if (!block.tab) {
        strip = null;
        const cell = element(parent, "div", undefined, "cell " + wide[block.width ?? (doc.layout === "dashboard" && block.kind === "chart" ? "half" : "full")]);
        draw(cell, block, index);
        return;
      }
      if (!strip || strip.parent !== parent) {
        const cell = element(parent, "div", undefined, "cell tabbed " + wide[block.width ?? "full"]);
        const bar = element(cell, "div", undefined, "tabs");
        bar.setAttribute("role", "tablist");
        strip = { parent, id: index, bar, body: element(cell, "div"), names: [] };
      }
      const group = strip;
      if (!group.names.includes(block.tab)) {
        group.names.push(block.tab);
        const tab = button(group.bar, block.tab, () => {
          state.tabs[group.id] = block.tab;
          build();
        });
        tab.setAttribute("role", "tab");
        tab.setAttribute("aria-selected", String((state.tabs[group.id] ?? group.names[0]) === block.tab));
      }
      if ((state.tabs[group.id] ?? group.names[0]) === block.tab) draw(group.body, block, index);
    });
  }
  update();
}

// Canvas reads any CSS colour, including spaces that chart drawing cannot parse.
function resolve(value) {
  try {
    const context = document.createElement("canvas").getContext("2d");
    context.fillStyle = value;
    context.fillRect(0, 0, 1, 1);
    const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
    return "#" + [r, g, b].map(part => part.toString(16).padStart(2, "0")).join("");
  } catch {
    return value;
  }
}

function applyTheme(variant, overrides = {}) {
  for (const [index, holder] of kept) if (doc.blocks[index].kind === "mermaid") {
    kept.delete(index);
    holder.remove();
  }
  root.dataset.theme = variant;
  for (const [key, value] of Object.entries(overrides)) root.style.setProperty("--" + key, value);
  const css = getComputedStyle(root);
  const color = name => resolve(css.getPropertyValue("--" + name).trim());
  colors = ["accent-text", "violet-text", "green-text", "orange-text", "yellow-text", "red-text", "fg2", "fg3"].map(color);
  theme = Object.fromEntries(["fg1", "fg2", "fg3", "bg1", "bg1-raised", "bg2", "border1", "border3", "red-text", "green-text"].map(name => [name, color(name)]));
  window.mermaid?.initialize({ startOnLoad: false, securityLevel: "strict", htmlLabels: false, theme: "base",
    flowchart: { htmlLabels: false, curve: "basis", padding: 14 }, fontFamily: '"Geist Variable", system-ui, sans-serif', suppressErrorRendering: true,
    themeVariables: { darkMode: variant === "dark", background: theme["bg1-raised"], primaryColor: theme.bg2, primaryTextColor: theme.fg1,
      primaryBorderColor: theme.border3, secondaryColor: theme.bg2, tertiaryColor: theme["bg1-raised"], lineColor: theme.fg3,
      clusterBkg: theme["bg1-raised"], clusterBorder: theme.border3, edgeLabelBackground: theme["bg1-raised"], titleColor: theme.fg2,
      noteBkgColor: theme.bg2, noteTextColor: theme.fg1, noteBorderColor: theme.border3, fontSize: "13px" } });
  build();
}

let scheduled = false;
function buildControls() {
  nav.replaceChildren();
  controls.replaceChildren();
  segmented(nav, "View", modes, modes.indexOf(state.mode), index => {
    state.mode = modes[index];
    build();
  });
  if (doc.filter) {
    const field = element(controls, "div", undefined, "field");
    element(field, "span", doc.filter);
    const options = ["All", ...filters.map(format)];
    const change = index => {
      state.filter = index - 1;
      update();
    };
    if (filters.length < 7) segmented(field, doc.filter, options, state.filter + 1, change);
    else select(field, doc.filter, options, state.filter + 1, change);
  }
  sliders.forEach((slider, i) => {
    const label = element(controls, "label", undefined, "field slider");
    element(label, "span", slider.label);
    const range = element(label, "input");
    const output = element(label, "output", format(state.values[i]));
    Object.assign(range, { type: "range", min: slider.min, max: slider.max, step: slider.step, value: state.values[i] });
    const paint = () => range.style.setProperty("--fill", (state.values[i] - slider.min) / (slider.max - slider.min) * 100 + "%");
    paint();
    range.oninput = () => {
      state.values[i] = range.valueAsNumber;
      output.value = format(state.values[i]);
      paint();
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        update();
      });
    };
  });
}

element(intro, "h1", doc.title);
if (doc.subtitle) element(intro, "p", doc.subtitle);
document.querySelector("footer").textContent = doc.source ?? "";
buildControls();
const autoTheme = () => system.matches ? "dark" : "light";
if (!root.hasAttribute("data-embedded")) {
  const picker = select(document.querySelector("header"), "Appearance", ["System", "Light", "Dark"], 0, apply);
  function apply() {
    applyTheme(["", "light", "dark"][picker.selectedIndex] || autoTheme());
  }
  system.onchange = apply;
  apply();
} else {
  // Keyboard events inside a sandboxed frame do not reach the dialog.
  window.addEventListener("keydown", event => {
    if (event.key === "Escape" && !event.defaultPrevented) {
      window.parent.postMessage({ type: "zeros-visualization-close" }, "*");
    }
  });
  window.addEventListener("message", event => {
    if (event.source !== window.parent || event.data?.type !== "zeros-appearance") return;
    const { variant, palette, restore } = event.data;
    if (restore) {
      Object.assign(state, restore);
      buildControls();
    }
    applyTheme(variant, palette);
  });
  new ResizeObserver(notify).observe(document.querySelector("main"));
}
// Charts drawn before the bundled face is ready would keep fallback metrics.
document.fonts?.ready.then(() => theme && plots.size && build());
