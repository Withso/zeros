// Zeros Playground: boards of full-window frames for design review. "Today"
// frames are the real app shell in an iframe; "Proposed" frames are built from
// real primitives and tokens. Development only.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { ChevronDown, Copy, GitBranch, Moon, Play, RotateCcw, Sun, Trash2 } from "lucide-react";
import { cn } from "@/renderer/shared/ui/cn";
import { SkeletonLine } from "@/renderer/shared/ui/primitives/skeleton";
import { DensityContext, PAGE_TITLE, ROW_HINT, ROW_LABEL, SECTION_TITLE } from "./proposed/settings-kit";
import {
  ProposedCapabilities, ProposedCustomizePage, ProposedGeneral, ProposedModels, ProposedRepository,
} from "./proposed/settings-pages";

type Theme = "dark" | "light";
const W = 1280;
const H = 800;

const ThemeContext = React.createContext<Theme>("dark");

function applyTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  document.documentElement.classList.toggle("dark", theme === "dark");
}

/** Scales a 1280×800 window to the column width, so every frame shows the whole window. */
function WindowFrame({ children }: { children: React.ReactNode }) {
  const ref = React.useRef<HTMLDivElement>(null);
  const [scale, setScale] = React.useState(0.5);
  React.useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setScale(el.clientWidth / W));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={ref} className="border-border3 relative w-full overflow-hidden rounded-xl border shadow-lg" style={{ height: H * scale }}>
      <div className="bg-bg1 absolute top-0 left-0 origin-top-left" style={{ width: W, height: H, transform: `scale(${scale})` }}>
        {children}
      </div>
    </div>
  );
}

function TodayFrame({ page }: { page: "settings" | "customize" | "dashboard" | "workspace" }) {
  const theme = React.useContext(ThemeContext);
  const ref = React.useRef<HTMLIFrameElement>(null);
  const [src] = React.useState(() => `./today-app.html?settings&conversation&shortcuts&page=${page}&theme=${theme}`);
  React.useEffect(() => {
    ref.current?.contentWindow?.postMessage({ playground: { type: "theme", theme } }, "*");
  }, [theme]);
  return <iframe ref={ref} src={src} title={`Today: ${page}`} className="size-full border-0" />;
}

function Frame({ label, note, tag, children }: { label: string; note?: string; tag?: "Today" | "Proposed"; children: React.ReactNode }) {
  return (
    <figure className="m-0 flex min-w-0 flex-col gap-2">
      <figcaption className="flex items-baseline gap-2 px-0.5">
        {tag && (
          <span className={cn("rounded-sm px-1.5 py-0.5 text-2xxs font-medium",
            tag === "Today" ? "bg-bg3 text-fg2" : "bg-accent-bg text-accent-text")}>{tag}</span>
        )}
        <span className="text-fg1 text-xs font-medium">{label}</span>
        {note && <span className="text-fg3 truncate text-3xxs">{note}</span>}
      </figcaption>
      {children}
    </figure>
  );
}

function Pair({ children }: { children: React.ReactNode }) {
  return <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">{children}</div>;
}

function Block({ title, children, description }: { title: string; description?: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-4">
      <header className="flex flex-col gap-1">
        <h2 className="text-fg1 m-0 text-sm font-semibold">{title}</h2>
        {description && <p className="text-fg3 m-0 max-w-180 text-xs leading-4.5">{description}</p>}
      </header>
      {children}
    </section>
  );
}

// ─── Boards ──────────────────────────────────────────────────────────────────

function SettingsBoard() {
  return (
    <>
      <Block title="General" description="Grouped cards on one column, one-line hints, every value shown as text you can change.">
        <Pair>
          <Frame tag="Today" label="Settings · General"><WindowFrame><TodayFrame page="settings" /></WindowFrame></Frame>
          <Frame tag="Proposed" label="Settings · General"><WindowFrame><ProposedGeneral /></WindowFrame></Frame>
        </Pair>
      </Block>
      <Block title="Scoped pages" description="Personal, organization and repository scopes share one page template. Repository rows say where a value comes from.">
        <Pair>
          <Frame tag="Proposed" label="Models" note="Scope picker in the header"><WindowFrame><ProposedModels /></WindowFrame></Frame>
          <Frame tag="Proposed" label="Repository · zeros-app" note="Inherited values and overrides"><WindowFrame><ProposedRepository /></WindowFrame></Frame>
        </Pair>
      </Block>
    </>
  );
}

function CustomizeBoard() {
  return (
    <>
      <Block title="Today" description="Customize is its own page with its own layout.">
        <Pair>
          <Frame tag="Today" label="Customize"><WindowFrame><TodayFrame page="customize" /></WindowFrame></Frame>
          <div />
        </Pair>
      </Block>
      <Block title="Where Customize lives" description="Option A folds it into Settings as Capabilities. Option B keeps a separate page on the Settings template, with a shorter sidebar.">
        <Pair>
          <Frame tag="Proposed" label="A · Inside Settings" note="Agents › Capabilities"><WindowFrame><ProposedCapabilities /></WindowFrame></Frame>
          <Frame tag="Proposed" label="B · Separate page" note="Same template"><WindowFrame><ProposedCustomizePage /></WindowFrame></Frame>
        </Pair>
      </Block>
    </>
  );
}

function DecisionsBoard() {
  return (
    <>
      <Block title="1 · Hint length" description="Long hints wrap to two lines and make rows uneven. Short hints keep every row one height; the detail moves to the help link.">
        <Pair>
          <Frame label="Long hints, wrapping"><WindowFrame><ProposedGeneral longHints /></WindowFrame></Frame>
          <Frame label="Short hints, one line"><WindowFrame><ProposedGeneral /></WindowFrame></Frame>
        </Pair>
      </Block>
      <Block title="2 · Settings ground" description="Cards on the base ground, or a raised ground with cards on top.">
        <Pair>
          <Frame label="Ground bg1, cards raised"><WindowFrame><ProposedGeneral ground="bg1" /></WindowFrame></Frame>
          <Frame label="Ground bg1-raised"><WindowFrame><ProposedGeneral ground="bg1-raised" /></WindowFrame></Frame>
        </Pair>
      </Block>
      <Block title="3 · Row height" description="44px rows with the hint below the label, or 32px rows with the hint beside it.">
        <Pair>
          <Frame label="44px rows"><WindowFrame><ProposedGeneral /></WindowFrame></Frame>
          <Frame label="32px rows">
            <WindowFrame><DensityContext.Provider value="compact"><ProposedGeneral /></DensityContext.Provider></WindowFrame>
          </Frame>
        </Pair>
      </Block>
      <Block title="4 · Type tiers" description="Four sizes cover Settings: page 18, section 14, label 13, hint 12. Weights stay at 450 and 500.">
        <TypeTiers />
      </Block>
      <Block title="5 · Hover and pressed" description="Hover is a light wash; pressed is the selected fill. Hover the buttons, then press and hold.">
        <Pair>
          <Demo label="Hover only"><Toolbar pressed={false} /></Demo>
          <Demo label="Hover, plus a pressed state"><Toolbar pressed /></Demo>
        </Pair>
      </Block>
      <Block title="6 · Skeleton timing" description="A skeleton that appears at once flashes on fast loads. Waiting 150ms first means fast loads show nothing at all.">
        <SkeletonTiming />
      </Block>
      <Block title="7 · Popover motion" description="A menu that appears instantly, or one that grows 4% from its trigger in 150ms.">
        <Pair>
          <Demo label="Instant"><PopoverDemo animated={false} /></Demo>
          <Demo label="Scale from trigger, 150ms"><PopoverDemo animated /></Demo>
        </Pair>
      </Block>
    </>
  );
}

// ─── Decision demos ──────────────────────────────────────────────────────────

function Demo({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Frame label={label}>
      <div className="bg-bg1 border-border3 flex h-56 items-center justify-center rounded-xl border">{children}</div>
    </Frame>
  );
}

function TypeTiers() {
  const tiers = [
    { cls: PAGE_TITLE, name: "Page title", spec: "18/24 · 500", text: "General" },
    { cls: SECTION_TITLE, name: "Section", spec: "14/20 · 500", text: "This Mac" },
    { cls: ROW_LABEL, name: "Label", spec: "13/18 · 450", text: "Keep awake while agents run" },
    { cls: ROW_HINT, name: "Hint", spec: "12/16 · 400", text: "Pauses below 10% battery" },
  ];
  return (
    <div className="bg-bg1 border-border3 divide-border1 flex flex-col divide-y rounded-xl border">
      {tiers.map((t) => (
        <div key={t.name} className="flex items-center gap-6 px-4 py-3">
          <span className="text-fg3 w-28 shrink-0 text-3xxs">{t.name}<br />{t.spec}</span>
          <span className={t.cls}>{t.text}</span>
        </div>
      ))}
    </div>
  );
}

function Toolbar({ pressed }: { pressed: boolean }) {
  const icons = [Copy, GitBranch, RotateCcw, Trash2];
  return (
    <div className="bg-bg1-raised border-border1 flex items-center gap-0.5 rounded-lg border p-1">
      {icons.map((Icon, i) => (
        <button key={i} type="button" className={cn(
          "text-fg2 hover:bg-bg1-raised-hover hover:text-fg1 flex size-7 items-center justify-center rounded-md transition-colors duration-fast ease-standard",
          pressed && "active:bg-selected-bg active:text-fg1",
        )}>
          <Icon className="size-3.5" strokeWidth={1.5} />
        </button>
      ))}
    </div>
  );
}

function SkeletonTiming() {
  const [duration, setDuration] = React.useState(100);
  const [run, setRun] = React.useState(0);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        {[100, 600].map((d) => (
          <button key={d} type="button" onClick={() => { setDuration(d); setRun((r) => r + 1); }}
            className={cn("h-7 rounded-md px-2.5 text-xs", duration === d ? "bg-selected-bg text-fg1" : "text-fg2 hover:bg-bg1-hover")}>
            {d === 100 ? "Fast load, 100ms" : "Slow load, 600ms"}
          </button>
        ))}
        <button type="button" onClick={() => setRun((r) => r + 1)} className="text-fg2 hover:bg-bg1-hover flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs">
          <Play className="size-3" strokeWidth={1.5} />Replay
        </button>
      </div>
      <Pair>
        <Demo label="Skeleton at once"><LoadingCard key={`a${run}`} duration={duration} delay={0} /></Demo>
        <Demo label="Skeleton after 150ms"><LoadingCard key={`b${run}`} duration={duration} delay={150} /></Demo>
      </Pair>
    </div>
  );
}

function LoadingCard({ duration, delay }: { duration: number; delay: number }) {
  const [phase, setPhase] = React.useState<"wait" | "skeleton" | "done">(delay ? "wait" : "skeleton");
  React.useEffect(() => {
    const timers = [window.setTimeout(() => setPhase("done"), duration)];
    if (delay && delay < duration) timers.push(window.setTimeout(() => setPhase((p) => (p === "wait" ? "skeleton" : p)), delay));
    return () => timers.forEach(clearTimeout);
  }, [duration, delay]);
  const rows = [["linear", "24 tools · OAuth"], ["github", "npx @example/github-mcp"], ["postgres", "Couldn't start"]];
  return (
    <div className="bg-bg1-raised border-border1 divide-border1 flex w-80 flex-col divide-y rounded-xl border">
      {rows.map(([name, hint]) => (
        <div key={name} className="flex h-11 flex-col justify-center gap-1 px-3">
          {phase === "done" ? (
            <><span className={ROW_LABEL}>{name}</span><span className={ROW_HINT}>{hint}</span></>
          ) : phase === "skeleton" ? (
            <><SkeletonLine className="w-20" /><SkeletonLine className="w-36" /></>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function PopoverDemo({ animated }: { animated: boolean }) {
  const [open, setOpen] = React.useState(false);
  return (
    <div className="relative">
      <button type="button" onClick={() => setOpen((o) => !o)}
        className="border-border3 text-fg1 hover:bg-bg1-hover inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-xs">
        Opus 5.5<ChevronDown className="text-fg3 size-3" strokeWidth={1.5} />
      </button>
      <div className={cn(
        "bg-bg1-raised border-border3 absolute top-8 left-0 z-10 flex w-44 origin-top-left flex-col rounded-lg border p-1 shadow-lg",
        animated && "transition-[opacity,scale] duration-base ease-standard",
        open ? "visible scale-100 opacity-100" : cn("invisible opacity-0", animated && "scale-96"),
      )}>
        {["Opus 5.5", "Sonnet 5.5", "Haiku 5.5"].map((m) => (
          <div key={m} className="text-fg1 hover:bg-bg1-raised-hover flex h-7 items-center rounded-md px-2 text-xs" onClick={() => setOpen(false)}>{m}</div>
        ))}
      </div>
    </div>
  );
}

// ─── App ─────────────────────────────────────────────────────────────────────

const BOARDS = [
  { id: "settings", label: "Settings", render: SettingsBoard },
  { id: "customize", label: "Customize", render: CustomizeBoard },
  { id: "decisions", label: "Open decisions", render: DecisionsBoard },
] as const;

function readHash() {
  const id = location.hash.slice(1);
  return BOARDS.some((b) => b.id === id) ? id : "settings";
}

function Playground() {
  const [board, setBoard] = React.useState(readHash);
  const [theme, setTheme] = React.useState<Theme>("dark");
  React.useEffect(() => applyTheme(theme), [theme]);
  React.useEffect(() => {
    const onHash = () => setBoard(readHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  const Board = BOARDS.find((b) => b.id === board)!.render;
  return (
    <ThemeContext.Provider value={theme}>
      <div className="bg-bg2 text-fg2 min-h-screen font-sans">
        <header className="bg-bg2/90 border-border1 sticky top-0 z-20 flex h-12 items-center gap-4 border-b px-4 backdrop-blur sm:px-6">
          <span className="text-fg1 text-sm font-semibold">Zeros Playground</span>
          <nav className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
            {BOARDS.map((b) => (
              <a key={b.id} href={`#${b.id}`} className={cn(
                "flex h-7 shrink-0 items-center rounded-md px-2.5 text-xs no-underline transition-colors duration-fast",
                b.id === board ? "bg-selected-bg text-fg1" : "text-fg2 hover:bg-bg2-hover",
              )}>{b.label}</a>
            ))}
          </nav>
          <button type="button" aria-label={theme === "dark" ? "Use light theme" : "Use dark theme"}
            onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
            className="text-fg2 hover:bg-bg2-hover flex size-7 items-center justify-center rounded-md">
            {theme === "dark" ? <Sun className="size-3.5" strokeWidth={1.5} /> : <Moon className="size-3.5" strokeWidth={1.5} />}
          </button>
        </header>
        <main key={board} className="mx-auto flex max-w-[1800px] flex-col gap-12 px-4 py-8 sm:px-6">
          <Board />
        </main>
      </div>
    </ThemeContext.Provider>
  );
}

createRoot(document.getElementById("root")!).render(<Playground />);
