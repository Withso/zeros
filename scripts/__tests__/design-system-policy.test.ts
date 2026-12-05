import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  baseUtility,
  collectFindings,
  compareToLedger,
  findCssSelectionEdges,
  tally,
} from "../design-system/ui-policy.mjs";
import { extractClassContexts } from "../design-system/class-candidates.mjs";

let root = "";

function write(rel: string, source: string): string {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, source);
  return file;
}

type Finding = { rule: string; file: string; key: string; line: number; message: string };

function findingsFor(rel: string, source: string): Finding[] {
  return collectFindings({ root, files: [write(rel, source)] });
}

const keys = (findings: Finding[]) =>
  findings.map((f) => `${f.rule}:${f.key}`).sort();

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "zeros-ui-policy-"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("baseUtility", () => {
  it("strips variants and important markers but not arbitrary values", () => {
    expect(baseUtility("hover:data-[state=open]:bg-bg2-hover")).toBe("bg-bg2-hover");
    expect(baseUtility("[&_svg]:size-3.5")).toBe("size-3.5");
    expect(baseUtility("md:!p-0")).toBe("p-0");
    expect(baseUtility("max-h-[calc(100%_-_8px)]")).toBe("max-h-[calc(100%_-_8px)]");
  });
});

describe("class context extraction", () => {
  it("retains conditional provenance through property lookups", () => {
    const file = write(
      "apps/desktop/src/renderer/features/conditional-class-context.tsx",
      `export const A = ({ visible }) => {
        const classes = visible ? { position: "absolute" } : {};
        return <div className={cn("bg-gradient-to-r", classes.position)} />;
      };`,
    );
    const { groups } = extractClassContexts({ files: [file], root });
    const group = [...groups.values()].find(({ tokens }) => tokens.has("bg-gradient-to-r"));
    expect([...group?.conditionalTokens ?? []]).toContain("absolute");
    expect([...group?.unconditionalTokens ?? []]).toContain("bg-gradient-to-r");
    expect([...group?.unconditionalTokens ?? []]).not.toContain("absolute");
  });
});

describe("class rules", () => {
  it("flags raw visual values and accepts tokens, widths, and local stacking", () => {
    const findings = findingsFor(
      "apps/desktop/src/renderer/features/a.tsx",
      `export const A = () => (
        <div className="text-[14px] leading-[1.6] rounded-[18px] z-[1000] shadow-lg text-fg2/60 gap-9 z-50 transition-all text-xl dark:bg-bg1
          text-sm rounded-md z-[2] z-1 ring-[3px] border-[1.5px] bg-[var(--switch-on-bg)] rounded-[calc(var(--radius-lg)*1.5)] shadow-[var(--shadow-dropdown)] gap-1.5 p-3.5 z-modal" />
      );`,
    );
    expect(keys(findings)).toEqual(
      [
        "arbitrary-value:leading-[1.6]",
        "arbitrary-value:rounded-[18px]",
        "arbitrary-value:text-[14px]",
        "arbitrary-value:z-[1000]",
        "dark-variant:dark:bg-bg1",
        "numeric-z:z-50",
        "off-scale-spacing:gap-9",
        "off-scale-text:text-xl",
        "stock-shadow:shadow-lg",
        "text-alpha:text-fg2/60",
        "transition-all:transition-all",
      ].sort(),
    );
  });

  it("pairs status text with its container only within one element", () => {
    const findings = findingsFor(
      "apps/desktop/src/renderer/features/b.tsx",
      `export const B = ({ failed }) => (
        <>
          <span className={cn("bg-red-bg", failed && "text-red-text")} />
          <span className="bg-red-bg text-red-on-bg" />
          <span className="text-red-text" />
        </>
      );`,
    );
    expect(keys(findings)).toEqual(["status-pairing:text-red-text on bg-red-bg"]);
  });

  it("keeps cva variants apart and re-expands shared constants at each use", () => {
    const variants = findingsFor(
      "apps/desktop/src/renderer/features/cva.tsx",
      `export const tone = cva("rounded-md", {
        variants: { kind: { danger: "bg-red-bg text-red-on-bg", plain: "text-red-text" } },
      });`,
    );
    expect(variants).toEqual([]);
    const shared = findingsFor(
      "apps/desktop/src/renderer/features/shared.tsx",
      `const BACKGROUND_CLASS = "bg-red-bg";
      export const X = () => <i className={cn(BACKGROUND_CLASS, "text-red-text")} />;`,
    );
    expect(keys(shared)).toEqual(["status-pairing:text-red-text on bg-red-bg"]);
  });

  it("treats every opacity syntax on a text tier as a fake tier", () => {
    const findings = findingsFor(
      "apps/desktop/src/renderer/features/alpha.tsx",
      'export const A = () => <i className="text-fg2/[.2] text-fg3/20.5 text-fg3/(--a)" />;',
    );
    expect(keys(findings)).toEqual(
      ["text-alpha:text-fg2/[.2]", "text-alpha:text-fg3/20.5", "text-alpha:text-fg3/(--a)"].sort(),
    );
  });

  it("flags raw controls outside shared/ui, except file and hidden inputs", () => {
    const feature = findingsFor(
      "apps/desktop/src/renderer/features/c.tsx",
      `export const C = () => (
        <form>
          <button type="button" />
          <input type="file" />
          <input type="hidden" />
          <input />
          <textarea />
        </form>
      );`,
    );
    expect(keys(feature)).toEqual(
      ["raw-control:button", "raw-control:input", "raw-control:textarea"].sort(),
    );
    const primitive = findingsFor(
      "apps/desktop/src/renderer/shared/ui/primitives/d.tsx",
      "export const D = () => <button type=\"button\" />;",
    );
    expect(primitive).toEqual([]);
  });

  it("asks for IconButton where a ghost Button does an icon-only job", () => {
    const feature = findingsFor(
      "apps/desktop/src/renderer/features/icons.tsx",
      `export const I = () => (
        <>
          <Button variant="ghost" size="icon-sm" aria-label="Close"><X /></Button>
          <Button variant="ghost" size="icon-compact" />
          <Button variant="secondary" size="icon-sm" aria-label="Stop"><Square /></Button>
          <Button variant="primary" size="icon" aria-label="Send"><ArrowUp /></Button>
          <Button variant="ghost">Cancel</Button>
        </>
      );`,
    );
    // Filled and bordered icon buttons and text buttons are not this finding.
    expect(keys(feature)).toEqual(["icon-only-button:Button size=icon", "icon-only-button:Button size=icon"]);
    const primitive = findingsFor(
      "apps/desktop/src/renderer/shared/ui/primitives/sidebar-trigger.tsx",
      'export const T = () => <Button variant="ghost" size="icon" />;',
    );
    expect(primitive).toEqual([]);
  });

  it("rejects decorative gradients and allows static pane-edge fades", () => {
    const feature = findingsFor(
      "apps/desktop/src/renderer/features/anti-slop.tsx",
      `export const A = () => (
        <>
          <div className="bg-gradient-to-r from-blue-bg to-violet-bg" />
          <div className="pointer-events-none absolute inset-y-0 right-0 w-6 bg-gradient-to-b from-(--pane-bg) to-transparent" />
          <div className="pointer-events-none absolute bottom-0 left-0 right-0 h-8 bg-gradient-to-t from-(--pane-bg) to-transparent" />
          <div className="pointer-events-none absolute top-0 left-0 right-[max(var(--scrollbar-size),var(--chat-aside-inset,0px))] h-8 bg-gradient-to-b from-(--pane-bg) to-transparent" />
          <div className="pointer-events-none absolute inset-y-0 right-full flex items-center bg-gradient-to-l from-(--row-fill) to-transparent" />
          <div className="bg-gradient-to-t from-blue-bg to-transparent" />
        </>
      );`,
    );
    expect(keys(feature)).toEqual([
      "decorative-gradient:bg-gradient-to-r",
      "decorative-gradient:bg-gradient-to-t",
    ]);
  });

  it("reports plain token gradient cards with min and max width utilities", () => {
    const minWidth = findingsFor(
      "apps/desktop/src/renderer/features/gradient-min-width-card.tsx",
      `export const A = () => <div className="bg-gradient-to-r from-blue-bg to-violet-bg min-w-0" />;`,
    );
    const maxWidth = findingsFor(
      "apps/desktop/src/renderer/features/gradient-max-width-card.tsx",
      `export const A = () => <div className="bg-gradient-to-r from-blue-bg to-violet-bg max-w-sm" />;`,
    );
    expect(keys(minWidth)).toEqual(["decorative-gradient:bg-gradient-to-r"]);
    expect(keys(maxWidth)).toEqual(["decorative-gradient:bg-gradient-to-r"]);
  });

  it("keeps pane-edge fades when conditional classes adjust their row geometry", () => {
    const feature = findingsFor(
      "apps/desktop/src/renderer/features/conditional-edge-fade.tsx",
      `export const A = ({ twoLine }) => <div className={cn("pointer-events-none absolute inset-y-0 right-0 flex w-12 items-center justify-end rounded-r-md bg-gradient-to-l from-(--row-fill) from-50% to-transparent pr-1 opacity-0 transition-none group-hover/workspace:opacity-100 focus-within:opacity-100", twoLine && "inset-y-auto top-0 h-[30px]")} />;`,
    );
    expect(keys(feature)).toEqual([]);
  });

  it("flags a base gradient despite a variant stop", () => {
    const findings = findingsFor(
      "apps/desktop/src/renderer/features/gradient-variant-stop.tsx",
      `export const A = () => <div className="bg-linear-to-r from-accent to-fg1 dark:to-fg2" />;`,
    );

    expect(keys(findings)).toContain("dark-variant:dark:to-fg2");
    expect(keys(findings)).toContain("decorative-gradient:bg-linear-to-r");
    expect(findings.find(({ rule }) => rule === "decorative-gradient")?.message).toBe(
      '"bg-linear-to-r" is a decorative gradient; use a flat token surface (static pane-edge fades are exempt).',
    );
  });

  it("flags a base gradient despite a conditional stop", () => {
    const findings = findingsFor(
      "apps/desktop/src/renderer/features/gradient-conditional-stop.tsx",
      `export const A = ({ active }) => <div className={cn("bg-linear-to-r from-accent to-fg1", active && "to-transparent")} />;`,
    );

    expect(keys(findings)).toContain("decorative-gradient:bg-linear-to-r");
  });

  it("flags base gradients when pane-edge utilities exist only in variants", () => {
    const feature = findingsFor(
      "apps/desktop/src/renderer/features/anti-slop-branches.tsx",
      `export const A = ({ mode }) => (
        <>
          <div className={cn(mode ? "h-screen items-start" : "min-h-0 items-center", "justify-center")} />
          <div className="bg-gradient-to-r md:pointer-events-none md:absolute md:inset-y-0 md:right-0 md:w-6 md:to-transparent" />
        </>
      );`,
    );
    expect(keys(feature)).toEqual(["decorative-gradient:bg-gradient-to-r"]);
  });

  it("flags base gradients but leaves variant-only gradients for review", () => {
    const feature = findingsFor(
      "apps/desktop/src/renderer/features/gradient-breakpoints.tsx",
      `export const A = () => (
        <>
          <div className="md:bg-gradient-to-r md:pointer-events-none md:absolute md:inset-y-0 md:right-0 md:w-6 to-transparent" />
          <div className="bg-gradient-to-r to-transparent md:pointer-events-none md:absolute md:inset-y-0 md:right-0 md:w-6" />
        </>
      );`,
    );
    expect(keys(feature)).toEqual(["decorative-gradient:bg-gradient-to-r"]);
  });

  it("does not infer responsive gradient override combinations", () => {
    const overriddenPosition = findingsFor(
      "apps/desktop/src/renderer/features/gradient-overridden-position.tsx",
      `export const A = () => <div className="pointer-events-none absolute inset-y-0 right-0 w-6 bg-gradient-to-r to-transparent md:static" />;`,
    );
    const overriddenStop = findingsFor(
      "apps/desktop/src/renderer/features/gradient-overridden-stop.tsx",
      `export const A = () => <div className="pointer-events-none absolute inset-y-0 right-0 w-6 bg-gradient-to-r to-transparent md:to-red-bg" />;`,
    );
    expect(keys(overriddenPosition)).toEqual([]);
    expect(keys(overriddenStop)).toEqual([]);
  });

  it("leaves variant-only gradients for review and preserves static pane-edge fades", () => {
    const cases = [
      `pointer-events-none absolute inset-y-0 right-0 w-6 to-transparent group-hover:bg-gradient-to-r`,
      `pointer-events-none absolute inset-y-0 right-0 w-6 to-transparent peer-checked:bg-gradient-to-r`,
      `pointer-events-none absolute inset-y-0 right-0 w-6 bg-gradient-to-r to-transparent md:top-2`,
      `pointer-events-none absolute inset-y-0 right-0 w-6 bg-gradient-to-r from-(--pane-bg) to-transparent md:to-50%`,
      `pointer-events-none absolute inset-y-0 right-0 w-6 bg-gradient-to-r to-transparent md:bg-none md:static`,
    ];
    const findings = cases.map((classes, index) =>
      keys(
        findingsFor(
          `apps/desktop/src/renderer/features/gradient-review-only-${index}.tsx`,
          `export const A = () => <div className="${classes}" />;`,
        ),
      ),
    );
    expect(findings).toEqual(cases.map(() => []));
    const conditionalGeometry = findingsFor(
      "apps/desktop/src/renderer/features/gradient-conditional-geometry.tsx",
      `export const A = ({ visible }) => <div className={cn("bg-gradient-to-r", visible && "pointer-events-none absolute inset-y-0 right-0 w-6 to-transparent")} />;`,
    );
    expect(keys(conditionalGeometry)).toEqual(["decorative-gradient:bg-gradient-to-r"]);
    const conditionalPath = findingsFor(
      "apps/desktop/src/renderer/features/gradient-conditional-path.tsx",
      `const classes = { position: visible ? "absolute" : "" }; export const A = ({ visible }) => <div className={cn("bg-gradient-to-r", classes.position)} />;`,
    );
    expect(keys(conditionalPath)).toEqual(["decorative-gradient:bg-gradient-to-r"]);
  });

  it("leaves gradient variants outside the static pane-edge subset", () => {
    const childSelectors = [
      "[&>span]:bg-gradient-to-r",
      "group-hover:bg-gradient-to-r",
      "peer-checked:bg-gradient-to-r",
      "before:bg-gradient-to-r",
      "*:bg-gradient-to-r",
    ];
    childSelectors.forEach((gradient, index) => {
      const feature = findingsFor(
        `apps/desktop/src/renderer/features/gradient-child-selector-${index}.tsx`,
        `export const A = () => <div className={cn("pointer-events-none absolute inset-y-0 right-0 w-6 to-transparent", "${gradient}")} />;`,
      );
      expect(keys(feature)).toEqual([]);
    });
    const sameElement = findingsFor(
      "apps/desktop/src/renderer/features/gradient-same-element-state.tsx",
      `export const A = () => <div className={cn("pointer-events-none absolute inset-y-0 right-0 w-6 to-transparent", "data-[state=active]:bg-gradient-to-r")} />;`,
    );
    const sameElementHover = findingsFor(
      "apps/desktop/src/renderer/features/gradient-same-element-hover.tsx",
      `export const A = () => <div className={cn("pointer-events-none absolute inset-y-0 right-0 w-6 to-transparent", "[&:hover]:bg-gradient-to-r")} />;`,
    );
    expect(keys(sameElement)).toEqual([]);
    expect(keys(sameElementHover)).toEqual([]);
  });

  it("flags a raised Surface nested in another raised Surface", () => {
    const feature = findingsFor(
      "apps/desktop/src/renderer/features/nested-surface.tsx",
      `export const A = () => (
        <>
          <Surface kind="raised"><div><Surface kind="raised" /></div></Surface>
          <Surface kind="canvas"><Surface kind="raised"><Surface kind="canvas" /></Surface></Surface>
        </>
      );`,
    );
    expect(keys(feature)).toEqual(["nested-card-surface:Surface kind=raised"]);
  });

  it("requires badges to carry text or an accessible name", () => {
    const feature = findingsFor(
      "apps/desktop/src/renderer/features/badges.tsx",
      `export const A = ({ count, condition }) => (
        <>
          <Badge />
          <Badge><Sparkles /></Badge>
          <Badge>{<Sparkles />}</Badge>
          <Badge>{null}</Badge>
          <Badge>{false}</Badge>
          <Badge>{""}</Badge>
          <Badge>{condition ? null : false}</Badge>
          <Badge>{condition ? <Sparkles /> : null}</Badge>
          <Badge aria-label="New"><Sparkles /></Badge>
          <Badge>{count}</Badge>
          <Badge>{condition ? count : null}</Badge>
          <Badge>Running</Badge>
          <Badge children="Running" />
          <Badge children={"Running"} />
          <Badge children={count} />
          <Badge children={<strong>Ready</strong>} />
          <Badge children={<Sparkles />} />
          <Badge children={null} />
          <Badge children={false} />
          <Badge children={condition ? count : null} />
          <Badge children={condition ? null : false} />
          <Badge children={[]} />
          <Badge children={[<Sparkles />]} />
          <Badge children={["Ready"]} />
          <Badge><span children="Ready" /></Badge>
          <Badge children={<span children="Ready" />} />
          <Badge children={[<span children="Ready" />]} />
          <Badge children={<Icon children="Ready" />} />
          <Badge children="Running"><Sparkles /></Badge>
          <Badge children={<Sparkles />}>Running</Badge>
        </>
      );`,
    );
    expect(keys(feature)).toEqual([
      "decorative-badge:Badge without text or accessible name",
      "decorative-badge:Badge without text or accessible name",
      "decorative-badge:Badge without text or accessible name",
      "decorative-badge:Badge without text or accessible name",
      "decorative-badge:Badge without text or accessible name",
      "decorative-badge:Badge without text or accessible name",
      "decorative-badge:Badge without text or accessible name",
      "decorative-badge:Badge without text or accessible name",
      "decorative-badge:Badge without text or accessible name",
      "decorative-badge:Badge without text or accessible name",
      "decorative-badge:Badge without text or accessible name",
      "decorative-badge:Badge without text or accessible name",
      "decorative-badge:Badge without text or accessible name",
      "decorative-badge:Badge without text or accessible name",
      "decorative-badge:Badge without text or accessible name",
      "decorative-badge:Badge without text or accessible name",
    ]);
  });

  it("rejects static emoji in rendered JSX but not comments or dynamic user content", () => {
    const feature = findingsFor(
      "apps/desktop/src/renderer/features/emoji.tsx",
      `export const A = ({ icon }) => (
        <>
          <span>🚀</span>
          <Button aria-label="✨" />
          <span>{icon}</span>
          <kbd>⌘↩</kbd>
          {/* 🚀 */}
        </>
      );`,
    );
    expect(keys(feature)).toEqual([
      "decorative-emoji:emoji",
      "decorative-emoji:emoji",
    ]);
  });

  it("checks JSX prop slots without treating them as nested visual children", () => {
    const feature = findingsFor(
      "apps/desktop/src/renderer/features/jsx-props.tsx",
      `export const A = () => (
        <>
          <Row status={<Badge />} icon={<span>🚀</span>} />
          <Surface kind="raised" content={<Surface kind="raised" />} />
        </>
      );`,
    );
    expect(keys(feature)).toEqual([
      "decorative-badge:Badge without text or accessible name",
      "decorative-emoji:emoji",
    ]);
  });

  // Regression: `relative${drag ? "ring-2" : ""}` rendered "relativering-2",
  // so the edit composer lost `relative` and its drag ring together.
  it("flags a className template that joins a class to an interpolation", () => {
    const feature = findingsFor(
      "apps/desktop/src/renderer/features/joined.tsx",
      `export const J = ({ drag, tone }: { drag: boolean; tone: string }) => (
        <>
          <div className={\`edit relative\${drag ? "ring-2" : ""}\`} />
          <div className={\`edit \${tone}border\`} />
          <div className={\`edit relative \${drag ? "ring-2" : ""}\`} />
          <div className={\`\${tone} edit\`} />
          <div className={cn("edit relative", drag && "ring-2")} />
        </>
      );`,
    );
    expect(keys(feature)).toEqual(["class-template-join:className", "class-template-join:className"]);
  });

  // Regression: pressed toggles, Ghost and Secondary buttons, Pills and the
  // segmented Tabs drew border4 or border2 on their selected state.
  it("flags an edge on a selected, pressed, active or current state, not focus or a checked box", () => {
    const findings = findingsFor(
      "apps/desktop/src/renderer/features/selected.tsx",
      `export const S = () => (
        <div className="aria-pressed:border-border4 data-[state=active]:border-(--segment-active-border) group-aria-pressed/row:ring-2 aria-[current=page]:border-b-fg1 data-[selected=true]:shadow-(--x) aria-selected:outline
          aria-pressed:bg-selected-bg aria-pressed:border-transparent data-[state=active]:shadow-none aria-[current=page]:border-b-2 aria-pressed:focus-visible:ring-[3px] data-[state=checked]:border-inverted-bg hover:border-border4" />
      );`,
    );
    expect(keys(findings)).toEqual(
      [
        "selection-edge:aria-[current=page]:border-b-fg1",
        "selection-edge:aria-pressed:border-border4",
        "selection-edge:aria-selected:outline",
        "selection-edge:data-[selected=true]:shadow-(--x)",
        "selection-edge:data-[state=active]:border-(--segment-active-border)",
        "selection-edge:group-aria-pressed/row:ring-2",
      ].sort(),
    );
  });

  // Regression: the GitHub method cards drew border4 and the composer's pills
  // a ring when chosen, through a condition the variant check never saw.
  it("flags an edge a selection condition adds, not a fill-coloured box, a drop target or focus", () => {
    const findings = findingsFor(
      "apps/desktop/src/renderer/features/conditional.tsx",
      `import { cn } from "@/renderer/shared/ui/cn";
      const ROW_CLASS = (current: boolean) => (current ? "aria-hidden:bg-bg1 shadow-sm" : "");
      export const C = ({ selected, isActive, tab, activeTab, dragActive, canConfigureActive, props, method }) => (
        <>
          <div className={cn("border", selected ? "border-border4 bg-bg1-hover" : "border-border2 hover:border-border3")} />
          <span className={cn("pill", props.selected && "ring-highlighted-bright/40 ring-2")} />
          <div className={cn(tab === activeTab && "inset-ring", method !== props.selectedMethod && "border-border4")} />
          <i className={!isActive ? "bg-bg1" : "outline"} />
          <b className={cn(selected ? "border-inverted-bg bg-inverted-bg" : "border-border4")} />
          <u className={cn(dragActive && "ring-2", canConfigureActive && "border-border2 border-t", selected && "bg-selected-bg focus-visible:ring-2")} />
          <Pill variant={selected ? "outline" : "ghost"} label={selected && "ring-2"} />
        </>
      );`,
    );
    expect(keys(findings)).toEqual([
      "selection-edge:activeTab: inset-ring",
      "selection-edge:current: shadow-sm",
      "selection-edge:isActive: outline",
      "selection-edge:selected: border-border4",
      "selection-edge:selected: ring-2",
      "selection-edge:selected: ring-highlighted-bright/40",
    ]);
  });

  it("flags an edge a CSS selection rule declares on its own element", () => {
    const css = [
      '.seg[aria-pressed="true"] {',
      "  background-color: var(--selected-bg);",
      "  box-shadow: inset 0 0 0 1px var(--border3);",
      "}",
      '/* .old[aria-pressed="true"] { border-color: red; } */',
      '.tool[aria-pressed="true"], .tool:hover { border-color: transparent; }',
      '.tab[data-state="active"] .label { outline: 1px solid red; }',
      '.tab[data-state="active"]:focus-visible { outline: 1px solid red; }',
      '@media (x) { .nav[aria-current="page"] { border-bottom: 2px solid var(--fg1); } }',
    ].join("\n");
    expect(findCssSelectionEdges(css)).toEqual([
      { line: 3, key: '.seg[aria-pressed="true"] { box-shadow }' },
      { line: 9, key: '.nav[aria-current="page"] { border-bottom }' },
    ]);
    // The ratchet reads the renderer's stylesheets, not harness ones.
    write("apps/desktop/src/renderer/features/seg.css", css);
    write("apps/desktop/src/renderer/harnesses/seg.css", css);
    const findings = collectFindings({ root, files: [] });
    expect(findings.map((f) => `${f.file}:${f.line}:${f.key}`)).toEqual([
      'apps/desktop/src/renderer/features/seg.css:3:.seg[aria-pressed="true"] { box-shadow }',
      'apps/desktop/src/renderer/features/seg.css:9:.nav[aria-current="page"] { border-bottom }',
    ]);
    rmSync(join(root, "apps/desktop/src/renderer/features/seg.css"));
    rmSync(join(root, "apps/desktop/src/renderer/harnesses/seg.css"));
  });

  it("skips harnesses and tests; an ignore directive hides its line but is itself counted", () => {
    expect(
      findingsFor(
        "apps/desktop/src/renderer/harnesses/harness-x.tsx",
        'export const H = () => <div className="z-50" />;',
      ),
    ).toEqual([]);
    expect(
      keys(
        findingsFor(
          "apps/desktop/src/renderer/features/e.tsx",
          `export const E = () => (
            // check:ui ignore-next — user color thumb must read on any color.
            <div className="shadow-[0_0_0_2px_white]" />
          );`,
        ),
      ),
    ).toEqual(["ignore-directive:check:ui ignore"]);
  });
});

describe("debt ledger", () => {
  const file = "apps/desktop/src/renderer/features/f.tsx";
  const finding = (key: string, line = 1) => ({
    rule: "numeric-z",
    file,
    key,
    line,
    message: "m",
  });

  it("fails on findings above the recorded debt and passes at it", () => {
    const ledger = { debt: tally([finding("z-50")]), exceptions: [] };
    expect(compareToLedger([finding("z-50")], ledger).violations).toEqual([]);
    const added = compareToLedger([finding("z-50"), finding("z-50", 9)], ledger);
    expect(added.violations).toHaveLength(2);
    expect(added.violations[0].message).toMatch(/2 here, 1 recorded/);
    // Trading one violation for another is not a wash: the new key fails and
    // the paid one must be pruned.
    const swapped = compareToLedger([finding("z-40")], ledger).violations;
    expect(swapped.map((v) => v.file)).toEqual([file, "styles/policy/ui-debt.json"]);
    expect(swapped[1].message).toMatch(/debt paid .*z-50: 1 → 0/);
  });

  it("requires pruning paid debt and prunes only downward", () => {
    const ledger = { debt: tally([finding("z-50"), finding("z-50", 2)]), exceptions: [] };
    const result = compareToLedger([finding("z-50")], ledger);
    expect(result.violations.map((v) => v.message).join("\n")).toMatch(/--prune-debt/);
    expect(result.pruned).toEqual({ "numeric-z": { [file]: { "z-50": 1 } } });
  });

  it("honors reviewed exceptions, reports stale ones, and rejects reasonless ones", () => {
    const exception = { rule: "numeric-z", file, key: "z-50", reason: "a reviewed boundary" };
    const ledger = { debt: {}, exceptions: [exception] };
    expect(compareToLedger([finding("z-50")], ledger).violations).toEqual([]);
    const stale = compareToLedger([], ledger).violations;
    expect(stale[0].kind).toBe("stale-exception");
    const reasonless = compareToLedger([finding("z-50")], {
      debt: {},
      exceptions: [{ rule: "numeric-z", file, key: "z-50" }],
    }).violations;
    expect(reasonless.map((v) => v.kind).sort()).toEqual(["invalid-exception", "new"]);
  });

  it("labels paid debt separately so pruning cannot hide other problems", () => {
    const ledger = { debt: tally([finding("z-50")]), exceptions: [{ rule: "numeric-z", file, key: "z-40", reason: "a reviewed boundary" }] };
    const kinds = compareToLedger([], ledger).violations.map((v) => v.kind).sort();
    expect(kinds).toEqual(["debt-paid", "stale-exception"]);
  });
});
