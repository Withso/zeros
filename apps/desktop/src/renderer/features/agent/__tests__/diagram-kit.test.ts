// Draws real diagrams in the real closed-off frame, in Chromium, and looks at
// the pixels of the finished pictures.
import { chromium, type Browser, type Page } from "@playwright/test";
import { visualizationSchema } from "@zeros/protocol/visualize";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { diagramFrameHtml } from "../../../shared/visualize/diagram-frame";
import { defaults, visualizationHtml } from "../../../shared/visualize/html";

const looks = ["dark", "light"] as const;
type Look = typeof looks[number];
interface Text { words: string; best: number; worst: number; ground: string }
interface Seen {
  /** Null: it stays code. */
  texts: Text[] | null;
  /** The colours of what `parts` finds. */
  parts: { color: string }[];
  tokens: Record<string, string>;
}

let browser: Browser;
/** Holds the frame that draws. */
let page: Page;
/** Shows a finished picture, to measure it. */
let shown: Page;
beforeAll(async () => {
  browser = await chromium.launch();
  [page, shown] = [await browser.newPage(), await browser.newPage()];
  await page.setContent(`<style>${defaults} body{margin:0}</style>`);
  await page.evaluate(async (html) => {
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts");
    frame.style.cssText = "width:640px;height:480px";
    frame.srcdoc = html;
    const ready = new Promise((resolve) => window.addEventListener("message", resolve, { once: true }));
    document.body.append(frame);
    await ready;
  }, await diagramFrameHtml());
}, 30_000);
afterAll(() => browser.close());

/** Draws the code and measures each text against what is really behind it, in
 * six parts from left to right. */
async function look(code: string, variant: Look, parts = ""): Promise<Seen> {
  const { svg, width, height } = await page.evaluate(([code, variant]) => {
    const frame = document.querySelector("iframe")!.contentWindow!;
    return new Promise<{ svg?: string; width: number; height: number }>((resolve) => {
      const receive = ({ source, data }: MessageEvent) => {
        if (source !== frame) return;
        window.removeEventListener("message", receive);
        resolve(data);
      };
      window.addEventListener("message", receive);
      frame.postMessage({ id: 1, code, variant }, "*");
    });
  }, [code, variant] as const);
  await shown.setContent(`<style>${defaults} body{margin:0}</style>${svg ?? ""}`);
  return shown.evaluate(async ([svg, width, height, variant, parts]) => {
    document.documentElement.dataset.theme = variant;
    const css = getComputedStyle(document.documentElement);
    const canvas = new OffscreenCanvas(1, 1).getContext("2d")!;
    const channels = (color: string) => {
      canvas.fillStyle = color;
      canvas.fillRect(0, 0, 1, 1);
      return [...canvas.getImageData(0, 0, 1, 1).data];
    };
    const tokens = Object.fromEntries(["bg1", "bg2", "border1", "accent-text", "violet-text"].map((name) => [name, String(channels(css.getPropertyValue("--" + name)))]));
    if (!svg) return { texts: null, parts: [], tokens };

    const light = ([r, g, b]: ArrayLike<number> & Iterable<number>) => [0.2126 * r, 0.7152 * g, 0.0722 * b].reduce((sum, part, index) => {
      const share = [0.2126, 0.7152, 0.0722][index], value = part / share / 255;
      return sum + share * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    }, 0);
    const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    const scale = 2;
    const paint = async (source: string) => {
      const image = new Image();
      image.src = "data:image/svg+xml," + encodeURIComponent(source);
      await image.decode();
      const context = new OffscreenCanvas(Math.ceil(width) * scale, Math.ceil(height) * scale).getContext("2d")!;
      context.fillStyle = css.getPropertyValue("--bg1");
      context.fillRect(0, 0, context.canvas.width, context.canvas.height);
      context.drawImage(image, 0, 0, width * scale, height * scale);
      return context;
    };
    const whole = await paint(svg);
    const bare = await paint(svg.replace("</svg>", "<style>text,text *{visibility:hidden!important}</style></svg>"));
    const drawing = document.querySelector("svg")!;
    const origin = drawing.getBoundingClientRect();
    const texts = [...drawing.querySelectorAll("text")]
      // The library hides some of its texts itself.
      .filter((text) => text.textContent!.trim() && text.getBoundingClientRect().width).map((text) => {
      const box = text.getBoundingClientRect();
      const columns = Array.from({ length: 6 }, (_, column) => {
        const area = [(box.left - origin.left + box.width * column / 6) * scale, (box.top - origin.top) * scale,
          Math.max(2, box.width / 6 * scale), Math.max(2, box.height * scale)].map(Math.floor) as [number, number, number, number];
        const [a, b] = [whole.getImageData(...area).data, bare.getImageData(...area).data];
        let best = 1;
        for (let at = 0; at < a.length; at += 4) best = Math.max(best, contrast(light(a.subarray(at, at + 3)), light(b.subarray(at, at + 3))));
        return best;
      });
      const middle = [(box.left - origin.left + box.width / 2) * scale, (box.top - origin.top + box.height / 2) * scale].map(Math.floor) as [number, number];
      return { words: text.textContent!.trim(), best: Math.max(...columns), worst: Math.min(...columns), ground: String([...bare.getImageData(...middle, 1, 1).data]) };
    });
    const found = parts ? [...drawing.querySelectorAll(parts)].map((node) => {
      const { fill, stroke } = getComputedStyle(node);
      return { color: String(channels(node.localName === "line" ? stroke : fill)) };
    }) : [];
    return { texts, parts: found, tokens };
  }, [svg, width, height, variant, parts] as const);
}

function contrast(...colors: string[]): number {
  const [dark, light] = colors.map((color) => color.split(",").slice(0, 3)
    .map((part) => Number(part) / 255).map((part) => part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4)
    .reduce((sum, part, index) => sum + part * [0.2126, 0.7152, 0.0722][index], 0)).sort((a, b) => a - b);
  return (light + 0.05) / (dark + 0.05);
}

/** Texts that cannot be read, or only in part. */
const unreadable = ({ texts }: Seen) => (texts ?? [{ words: "stayed code", best: 0, worst: 0, ground: "" }])
  .filter(({ words, best, worst }) => best < 3.2 || (words.length > 8 && worst < 1.8));

const plan = `gantt
  dateFormat YYYY-MM-DD
  excludes weekends
  section Build
  A task with a rather long name :a1, 2026-01-05, 1d
  Second :a2, after a1, 12d
  Third one is long too :crit, a3, after a2, 1d`;

describe.each(looks)("a diagram in %s", (variant) => {
  it("shows the numbers of numbered messages", async () => {
    for (const code of ["sequenceDiagram\nautonumber\nA->>B: Hello\nB-->>A: Fine",
      "sequenceDiagram\nautonumber\nrect aliceblue\nA->>B: Hello\nend\nrect midnightblue\nB-->>A: Fine\nend"]) {
      const seen = await look(code, variant);
      expect(seen.texts!.map(({ words }) => words)).toEqual(expect.arrayContaining(["1", "2"]));
      expect(unreadable(seen)).toEqual([]);
    }
  });

  it("draws messages that are seen in a light part and in a dark one", async () => {
    const { parts } = await look("sequenceDiagram\nA->>B: Hello\nB-->>A: Fine", variant, "[class^='messageLine']");
    expect(parts).toHaveLength(2);
    for (const { color } of parts) for (const ground of ["240,248,255", "20,20,20"]) expect(contrast(color, ground)).toBeGreaterThan(2.5);
  });

  it("shows the words on an arrow inside a group its author coloured", async () => {
    for (const fill of ["aliceblue", "midnightblue"]) {
      const seen = await look(`flowchart LR\nsubgraph S[Service]\nA -->|calls| B\nend\nB -- then --> C\nstyle S fill:${fill}`, variant);
      expect(seen.texts!.map(({ words }) => words)).toEqual(expect.arrayContaining(["calls", "then"]));
      expect(unreadable(seen)).toEqual([]);
    }
  });

  it("keeps the days a plan leaves out and its grid quiet", async () => {
    const days = await look(plan, variant, ".exclude-range");
    expect(unreadable(days)).toEqual([]);
    expect(days.parts.length).toBeGreaterThan(1);
    expect(new Set(days.parts.map(({ color }) => color))).toEqual(new Set([days.tokens.bg2]));
    const grid = await look(plan, variant, ".grid .tick line");
    expect(grid.parts.length).toBeGreaterThan(3);
    expect(new Set(grid.parts.map(({ color }) => color))).toEqual(new Set([grid.tokens.border1]));
  });

  it("gives the people of a journey the app's colours", async () => {
    const { parts, tokens } = await look("journey\ntitle Day\nsection Work\nTea: 5: Me\nCode: 2: Me, Cat", variant, "circle[class^='actor-']");
    expect(new Set(parts.map(({ color }) => color))).toEqual(new Set([tokens["accent-text"], tokens["violet-text"]]));
  });

  it("shows the boxes of a timeline on the page", async () => {
    const { texts, tokens } = await look("timeline\ntitle History\n2024 : Start\n2025 : Beta : Alpha", variant);
    const boxes = texts!.filter(({ words }) => words !== "History");
    expect(boxes.map(({ words }) => words)).toEqual(expect.arrayContaining(["2024", "Start", "Beta", "Alpha"]));
    for (const { words, ground } of boxes) expect(contrast(ground, tokens.bg1), words).toBeGreaterThan(1.15);
  });

  it("keeps words readable that reach over two grounds", async () => {
    const seen = await look("sequenceDiagram\nbox lightyellow Front\nparticipant A\nend\nbox midnightblue Back\nparticipant B\nend\nA->>B: Hello there, over both", variant);
    expect(unreadable(seen)).toEqual([]);
  });

  it.each(Object.entries({
    flowchart: "flowchart TD\nA[Ok]:::good --> B{Check}:::warn\nB -->|no| C[Bad]:::bad\nclassDef good fill:honeydew,stroke:green\nclassDef warn fill:lemonchiffon,color:saddlebrown\nclassDef bad fill:mistyrose,stroke:crimson",
    "two author colours": "flowchart LR\nA[Start]-->B[End]\nstyle A fill:violet,stroke-width:4px\nstyle B fill:lightsteelblue,color:white",
    sequence: "sequenceDiagram\nactor A\nA->>+B: Hello\nNote right of B: thinks\nalt yes\nB-->>-A: Fine\nelse no\nB-->>A: Bad\nend",
    state: "stateDiagram-v2\n[*] --> A\nA --> B : go on\nstate Inner {\nC --> D : inside\n}\nclassDef hot fill:khaki\nclass A hot",
    entities: "erDiagram\nUSER ||--o{ ORDER : places\nUSER {\nint id PK \"the key\"\nstring name\n}",
    class: "classDiagram\nclass A { +int r }\nnote for A \"Round\"\nA \"1\" --> \"*\" B : has",
    plan: "gantt\ntitle Plan\ndateFormat YYYY-MM-DD\nsection Build\nFirst :done, a1, 2026-01-01, 5d\nSecond :active, a2, after a1, 4d\nThird :crit, a3, after a2, 3d\nMoment :milestone, after a3, 0d",
    pie: "pie showData title Pets\n\"Dogs\" : 38\n\"Cats\" : 30\n\"Birds\" : 12\n\"Fish\" : 9",
    "mind map": "mindmap\n  root((Zeros))\n    Chat\n      Find\n    Files\n      Preview\n    Review",
    timeline: "timeline\ntitle History\nsection Old\n2024 : Start\n2025 : Beta : Alpha\nsection New\n2026 : Release",
    journey: "journey\ntitle Day\nsection Work\nTea: 5: Me\nCode: 2: Me, Cat",
    git: "gitGraph\ncommit id: \"one\" tag: \"v1\"\nbranch dev\ncommit\ncheckout main\nmerge dev",
    quadrant: "quadrantChart\ntitle Reach\nx-axis Low --> High\ny-axis Low --> High\nquadrant-1 Expand\nquadrant-2 Promote\nFirst: [0.3, 0.6]",
    chart: "xychart-beta\ntitle \"Sales\"\nx-axis [jan, feb, mar]\ny-axis \"Money\" 0 --> 9\nbar [5, 6, 7]\nline [4, 6, 8]",
    requirement: "requirementDiagram\nrequirement r1 {\nid: 1\ntext: hello\nrisk: high\nverifymethod: test\n}\nelement e1 {\ntype: part\n}\ne1 - satisfies -> r1",
    context: "C4Context\ntitle System\nPerson(a, \"Customer\", \"A person\")\nSystem(b,\"Shop\",\"Sells\")\nRel(a,b,\"buys\",\"https\")",
    packet: "packet-beta\n0-15: \"Source port\"\n16-31: \"Target port\"",
    flows: "sankey-beta\nCoal,Power,25\nGas,Power,15",
    radar: "radar-beta\naxis a[\"Speed\"], b[\"Cost\"], c[\"Care\"]\ncurve x[\"One\"]{3,4,5}\nmax 5",
    kanban: "kanban\n  Todo\n    [Write docs]\n  Done\n    [Ship it]",
    treemap: "treemap-beta\n\"Root\"\n    \"A\": 30\n    \"B\": 20",
    blocks: "block-beta\ncolumns 2\na[\"First\"] b[\"Second\"]\na --> b",
    services: "architecture-beta\ngroup api(cloud)[API]\nservice db(database)[Data] in api\nservice web(server)[Web] in api\ndb:L -- R:web",
  }))("has only words that can be read: %s", async (_name, code) => {
    expect(unreadable(await look(code, variant))).toEqual([]);
  });
});

async function savedDiagram(source: string, colorScheme: Look = "dark") {
  const saved = await browser.newPage({ colorScheme });
  const doc = visualizationSchema.parse({
    version: 1, title: "Report", columns: [], rows: [], blocks: [{ kind: "mermaid", source }],
  });
  await saved.setContent(await visualizationHtml(doc));
  await saved.locator(".diagram svg").waitFor();
  return saved;
}

it("matches a multiline box to its source when picked", async () => {
  const saved = await savedDiagram("flowchart LR\nA[Start<br/>here] --> B[Next]");
  const node = saved.locator(".node").first();
  await node.click();
  const detail = saved.locator(".detail");
  expect.soft(await detail.locator("strong").textContent()).toBe("Start here");
  expect(await detail.locator("span").allTextContents()).toEqual(["A[Start here] --> B[Next]"]);
  await saved.close();
});

it("finds the source by box id when escapes or formatting change the label", async () => {
  const lines = [
    'A["Say #quot;hi#quot;"] --> AB[Other]',
    'B["Tea &amp; coffee"] --> AB',
    'step-one["`**Check** this`"] --> AB',
  ];
  const saved = await savedDiagram(["flowchart LR", ...lines].join("\n"));
  for (const [index, id] of ["A", "B", "step-one"].entries()) {
    await saved.locator(`.node[id*="-flowchart-${id}-"]`).click();
    expect.soft(await saved.locator(".detail span").allTextContents()).toEqual([lines[index]]);
  }
  await saved.close();
});

it("zooms from the displayed width of a fitted wide diagram", async () => {
  const source = Array.from({ length: 36 }, (_, i) => `N${i}[Checkpoint ${i}]`).join(" --> ");
  const saved = await savedDiagram("flowchart LR\n" + source);
  const width = () => saved.locator(".diagram svg").evaluate(svg => svg.getBoundingClientRect().width);
  const click = (name: string) => saved.getByRole("button", { name }).click();
  const fitted = await width();
  await click("Zoom out");
  expect(await width()).toBeCloseTo(fitted / 1.25, 1);
  await click("Zoom out");
  expect(await width()).toBeCloseTo(fitted / 1.25 ** 2, 1);
  await click("Fit");
  expect(await width()).toBe(fitted);
  await click("Zoom in");
  expect(await width()).toBeCloseTo(fitted * 1.25, 1);
  await saved.close();
});

describe.each(looks)("a visualization in %s", (variant) => {
  it("corrects author text below 4.5 against each box", async () => {
    const saved = await savedDiagram("flowchart LR\nA[Start] --> B[End]\nstyle A fill:white,color:grey\nstyle B fill:steelblue,color:white", variant);
    const colors = await saved.locator(".node").evaluateAll(nodes => nodes.map(node => {
      const fill = (selector: string) => getComputedStyle(node.querySelector(selector)!).fill.slice(4, -1);
      return [fill("rect"), fill(".text-inner-tspan")];
    }));
    await saved.close();
    expect(colors).toHaveLength(2);
    for (const pair of colors) expect.soft(contrast(...pair)).toBeGreaterThanOrEqual(4.5);
  });

  it("shows nine distinct slices with readable labels and a matching legend", async () => {
    const saved = await savedDiagram('pie title Pets\n"Dogs" : 38\n"Cats" : 30\n"Birds" : 12\n"Fish" : 9\n"Mice" : 8\n"Rabbits" : 7\n"Snakes" : 6\n"Turtles" : 5\n"Other" : 4', variant);
    const { ground, slices, separators, legend, labels, words, fits } = await saved.locator(".diagram svg").evaluate(svg => {
      const context = new OffscreenCanvas(1, 1).getContext("2d")!;
      const color = (value: string) => {
        context.fillStyle = value;
        context.fillRect(0, 0, 1, 1);
        return String(context.getImageData(0, 0, 1, 1).data);
      };
      const fills = (selector: string) => [...svg.querySelectorAll(selector)].map(node => color(getComputedStyle(node).fill));
      const rim = svg.querySelector(".pieOuterCircle")!.getBoundingClientRect();
      return {
        ground: color(getComputedStyle(svg).getPropertyValue("--bg1-raised")),
        separators: [...svg.querySelectorAll(".pieCircle")].map(node => color(getComputedStyle(node).stroke)),
        slices: fills(".pieCircle"), legend: fills(".legend rect"), labels: fills(".slice"), words: fills(".legend text, .pieTitleText"),
        fits: rim.bottom <= svg.getBoundingClientRect().bottom && rim.bottom <= svg.parentElement!.getBoundingClientRect().bottom,
      };
    });
    await saved.close();
    expect(fits).toBe(true);
    expect(new Set(slices).size).toBe(9);
    expect(legend).toEqual(slices);
    expect(separators).toEqual(slices.map(() => ground));
    expect(labels).toHaveLength(9);
    expect(words).toHaveLength(10);
    for (const [index, slice] of slices.entries()) {
      expect(contrast(slice, ground)).toBeGreaterThanOrEqual(3);
      expect(contrast(labels[index], slice)).toBeGreaterThanOrEqual(4.5);
    }
    for (const word of words) expect(contrast(word, ground)).toBeGreaterThanOrEqual(4.5);
  });
});

it("keeps the second box in place when removing a fragment link", async () => {
  const saved = await savedDiagram('flowchart LR; A[Start] --> B[End]; click B "#end"');
  const drawing = saved.locator(".diagram svg");
  expect(await drawing.locator("a").count()).toBe(0);
  const boxes = await drawing.locator(".node").evaluateAll(nodes => nodes.map(node => {
    const { left, right } = node.getBoundingClientRect();
    return { left, right };
  }));
  await saved.close();
  expect(boxes).toHaveLength(2);
  expect(boxes[1].left).toBeGreaterThan(boxes[0].right);
});
