// Development-only page: every shared part of the new agent chat's look, each with a name to photograph it by.
// ?theme=light, ?only=<name>,<name>
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import { useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { ArrowDown, Bot, ChevronRight, Clock3, MemoryStick, ServerOff, Settings, TriangleAlert, Wrench, Zap } from "lucide-react";
import { cn } from "../shared/ui";
import { Pill } from "../shared/ui/primitives/pill";
import { ProgressBar } from "../shared/ui/primitives/progress-bar";
import { TooltipProvider } from "../shared/ui/primitives/tooltip";
import { Act, Asks, Below, BelowButton, Card, Choice, Choices, Doc, Entry, EntryLines, Fields, Frame, FrameHost, FrameProvider, FrameRow, FrameRows, Grey, InFrame, Inner, Inside, Logo, Menu, MENU_APART, MenuFoot, MenuHead, MenuRow, MenuRows, Notice, RefName, RoundRow, RoundSign, Said, Site, Thing, type FramePiece } from "../features/agent/next/look";

const query = new URLSearchParams(location.search), only = query.get("only")?.split(",");
document.documentElement.dataset.theme = query.get("theme") ?? "dark";
const nothing = () => {};
const act = (label: string) => ({ label, onClick: nothing });

/** Stands where the box stands, until the new one is here. */
const Box = ({ say = "Send follow up" }: { say?: string }) => (
  <div className="bg-composer-bg text-fg3 text-reading flex h-22 w-full flex-col rounded-2xl border border-(--composer-border) px-3.5 py-3">{say}</div>
);
const YES = <Choices><Choice say="Yes" enter /><Choice say="Allow all commands in this chat" /><Choice say="No" /></Choices>;
const box = (top: ReactNode, say?: string) => <Frame top={top}><Box say={say} /></Frame>;
const PLAN = ["Read both dates in the invoice’s own time zone", "Change the three places that compare them", "Run the tests in Lisbon, Berlin and Tokyo", "Write two lines for the release notes", "Ask Robin to read the export", "Open the pull request", "Tell the team", "Close the issue"];
const LONG = "The request could not be read, because one of the files in this message has a name with more than two hundred letters. Give the file a shorter name, or take it out of the message, and send it again.";
const QUESTION = "The release notes name the people who reported a mistake. Two of them wrote that they would rather not be named, and one didn’t answer. Who should the notes for 2.15 be written for, and with which names?";

/** What hangs itself in, as the parts of the chat do. */
function Together() {
  const [there, setThere] = useState<string[]>(["agents", "waiting", "question"]);
  const piece = (id: string, rank: FramePiece["rank"], button: FramePiece["button"], draw: (p: { open: boolean; fold?: () => void }) => ReactNode, comesSmall?: boolean) =>
    there.includes(id) && <InFrame key={id} id={id} rank={rank} button={button} comesSmall={comesSmall}>{draw}</InFrame>;
  const toggle = (id: string) => setThere((now) => (now.includes(id) ? now.filter((each) => each !== id) : [...now, id]));
  return <>
    <div className="mb-3 flex flex-wrap gap-1">{["agents", "waiting", "question", "permission", "plan", "notice", "aside"].map((id) => <Act key={id} tone={there.includes(id) ? "accent" : "grey"} onClick={() => toggle(id)}>{id}</Act>)}</div>
    <FrameProvider>
      {piece("agents", "beside", { say: "2 agents working", short: 2, sign: Bot }, ({ fold }) => <div className="border-border2 flex items-center justify-between rounded-xl border p-3 text-xs">In the background<Act tone="grey" onClick={fold}>Fold</Act></div>)}
      {piece("waiting", "waiting", { say: "2 messages wait", short: 2, sign: Clock3 }, () => <FrameRows><FrameRow>Then write the release notes for 2.15.</FrameRow><FrameRow>And look at the reminder too.</FrameRow></FrameRows>)}
      {piece("notice", "wrong", { say: "Model not changed", sign: TriangleAlert }, () => <Notice red title="Model not changed" more="Still Opus 5.6" main={act("Try again")} />)}
      {piece("question", "question", { say: "1 question", needsYou: true }, ({ fold }) => <Asks title="Who are the release notes for?" onFold={fold} close={act("Stop agent")} foot={<Act tone="grey" className="ml-auto">Skip</Act>}><Choices><Choice n={1} say="Customers" /><Choice n={2} say="The team" /></Choices></Asks>)}
      {piece("permission", "permission", { say: "Needs approval", needsYou: true }, ({ fold }) => <Asks title="Run this command?" onFold={fold}><Thing code>pnpm test src/invoice</Thing>{YES}</Asks>)}
      {piece("plan", "plan", { say: "Plan ready", needsYou: true }, ({ fold }) => <Asks title="Plan ready" onFold={fold} foot={<Act>Approve</Act>}><Thing>{PLAN[0]}</Thing></Asks>)}
      {piece("aside", "question", { say: "1 question" }, ({ fold }) => <Asks title="Which color do you like?" onFold={fold}><Choices><Choice n={1} say="Green" /></Choices></Asks>, true)}
      <FrameHost end={<RoundSign label="Latest message"><ArrowDown size={14} /></RoundSign>}><Box /></FrameHost>
    </FrameProvider>
  </>;
}

const PARTS: [name: string, label: string, node: ReactNode, width?: number][] = [
  ["plain", "Nothing to say, so no frame", box(null)],
  ["notice", "A notice", box(<Notice agent="claude" title="Sign in to Claude" main={act("Sign in")} />)],
  ["notice-red", "Something broke", box(<Notice red title="Couldn’t wake" more="Your work is kept" main={act("Wake workspace")} />)],
  ["notice-grey", "Only to know", box(<Notice sign={ServerOff} title="Offline" more="Last seen 3 days ago" onClose={nothing} />)],
  ["notice-two", "Two buttons", box(<Notice sign={MemoryStick} title="5-hour limit reached" also={act("Details")} main={act("Resume at 11:50 PM")} />)],
  ["notice-details", "With Details", box(<Notice agent="claude" red title="Claude couldn’t finish" details="API Error: 529 Overloaded." code main={act("Try again")} />)],
  ["notice-narrow", "A notice in a narrow chat", box(<Notice red title="Model not changed" more="Still Opus 5.6" main={act("Try again")} />), 328],
  ["rows", "Rows in the frame", box(<FrameRows><FrameRow>Then write the release notes for 2.15.</FrameRow><FrameRow>And look at the reminder too.</FrameRow></FrameRows>)],
  ["command", "A command", box(<Asks title="Run this command?" onFold={nothing}><Thing code>pnpm test src/invoice</Thing><Grey>Runs the invoice tests</Grey>{YES}</Asks>, "Tell Claude what to do instead")],
  ["site", "A website", box(<Asks title="Open this website?" onFold={nothing}><Thing><Site at="https://ledger.acme.example" /></Thing>{YES}</Asks>)],
  ["files", "Files", box(<Asks title="Apply 2 changes?" onFold={nothing}><Thing className="flex flex-col gap-1"><Doc name="due.ts" where="src/invoice" /><Doc name="due.test.ts" where="src/invoice" /></Thing>{YES}</Asks>)],
  ["question", "A question", box(<Asks title="Who are the release notes for?" count="1 of 2" onFold={nothing} close={act("Stop agent")} foot={<Act tone="grey" className="ml-auto">Skip</Act>}><Choices><Choice n={1} say="Customers" more="Only what they notice, in plain words" /><Choice n={2} say="The team" more="Every merged change, with its number" /></Choices></Asks>, "Answer Claude, or choose above")],
  ["long", "At most half as high as the chat", box(<Asks title="Plan ready" onFold={nothing} foot={<Act>Approve</Act>}><Thing>{PLAN.map((say, n) => <p key={say} className="m-0 py-0.5">{n + 1}. {say}</p>)}</Thing></Asks>)],
  ["question-low", "A long question in a low chat scrolls with its answers", box(<Asks title={QUESTION} onFold={nothing} foot={<Act tone="grey" className="ml-auto">Skip</Act>}><Choices><Choice n={1} say="Customers" /><Choice n={2} say="The team" /></Choices></Asks>), 328],
  ["notice-low", "A notice with Details in a low chat: press it", box(<Notice agent="claude" red title="Claude couldn’t finish" details={LONG.repeat(3)} code main={act("Try again")} />), 328],
  ["command-narrow", "In a narrow chat", box(<Asks title="Run this command?" onFold={nothing}><Thing code>pnpm test src/invoice --reporter=verbose</Thing><Grey>Runs the invoice tests</Grey>{YES}</Asks>), 328],
  ["field", "A field", box(<Asks title="Where should this issue go?"><Fields><Entry label="Title" defaultValue="The invoice test fails in Lisbon" /><EntryLines label="Note" placeholder="A note for the team" rows={2} /></Fields><Choices><Choice say="Decline" /></Choices></Asks>)],
  ["round", "The small round buttons", <RoundRow key="r" end={<RoundSign label="Latest message"><ArrowDown size={14} /></RoundSign>} buttons={[{ id: "q", say: "1 question", needsYou: true, time: "0:42", lastMinute: true, onClick: nothing }, { id: "a", say: "2 agents working", short: 2, sign: Bot, open: true, onClick: nothing }, { id: "w", say: "2 messages wait", short: 2, sign: Clock3, onClick: nothing }]} />],
  ["round-narrow", "Where their words don’t fit", <RoundRow key="r" end={<RoundSign label="Latest message"><ArrowDown size={14} /></RoundSign>} buttons={[{ id: "q", say: "1 question", needsYou: true, onClick: nothing }, { id: "a", say: "2 agents working", short: 2, sign: Bot, onClick: nothing }, { id: "w", say: "2 messages wait", short: 2, sign: Clock3, onClick: nothing }]} />, 328],
  ["card", "Grey card in the chat", <Card key="c" agent="claude" title="Claude is overloaded" more="Try again in a few minutes" details="API Error: 529 Overloaded." code main={act("Try again")} />],
  ["card-details", "With Details open: press it", <Card key="c" agent="claude" title="Claude is overloaded" more="Try again in a few minutes" details="API Error: 529 Overloaded." code alsoOpen={act("In a new chat")} main={act("Try again")} />],
  ["card-words", "With the agent’s own words", <Card key="c" agent="codex" title="Codex couldn’t finish" words={LONG} also={act("In a new chat")} main={act("Try again")} />],
  ["card-short", "Only a title", <Card key="c" agent="cursor" title="Cursor couldn’t finish" also={act("In a new chat")} main={act("Continue")} />],
  ["card-narrow", "In a narrow chat", <Card key="c" agent="claude" title="Claude is overloaded" more="Try again in a few minutes" details="API Error: 529 Overloaded." main={act("Try again")} />, 310],
  ["said", "Grey lines in the chat", <div key="s" className="flex flex-col gap-2"><Said sign={TriangleAlert} main={act("Switch to Manual")}>Auto couldn’t check <code className="font-code">rm -rf dist</code></Said><Said agent="claude" words={LONG}>Claude was overloaded</Said><Said agent="codex" more="12:40">Codex changed to GPT-5.6</Said></div>],
  ["menu", "A plain menu", <Menu key="m" list className="w-48"><MenuRows>{["Copy", "Edit", "In a new chat"].map((say) => <MenuRow key={say} onClick={nothing}>{say}</MenuRow>)}</MenuRows><MenuFoot className="text-fg2">Show all 7</MenuFoot></Menu>],
  ["menu-apart", "A menu in which one part stands apart", <Menu key="m" list className={cn(MENU_APART, "w-75")}><Inside className="p-1"><MenuHead end="80k of 200k"><span className="font-medium">Context</span></MenuHead><MenuRows className="gap-1 px-2 py-1"><ProgressBar value={40} aria-label="Context" /><div className="text-fg2 flex items-center justify-between text-xs leading-4.5">Compact at<span className="flex items-center gap-1">170k<ChevronRight size={12} /></span></div></MenuRows></Inside><Below><BelowButton>Compact now</BelowButton></Below></Menu>],
  ["menu-tools", "The same with signs", <Menu key="m" list className={cn(MENU_APART, "w-90")}><Inside className="p-1"><MenuHead quiet>Tools in this chat</MenuHead><MenuRows>{[["Issues", "24 tools"], ["Team docs", "1 tool"], ["repo-tools", "4 tools"]].map(([name, end]) => <MenuRow key={name}><Wrench size={16} className="text-fg2" /><span className="min-w-0 flex-1 truncate">{name}</span><span className="text-fg3">{end}</span></MenuRow>)}</MenuRows></Inside><Below><BelowButton sign={<Settings />}>Manage tools</BelowButton></Below></Menu>],
  ["menu-models", "Two short ones below", <Menu key="m" list className={cn(MENU_APART, "w-75")}><Inside className="p-1"><MenuRows>{["Opus 5.6", "Sonnet 5.6"].map((say) => <MenuRow key={say} onClick={nothing}>{say}</MenuRow>)}</MenuRows></Inside><Below className="justify-between"><BelowButton short>Default</BelowButton><BelowButton short sign={<Settings size={14} />}>Edit</BelowButton></Below></Menu>],
  ["card-pill", "The small card of a pill", <Menu key="m" className="w-90"><MenuHead end="src/invoice">due.ts</MenuHead><Inner code="small">{"export const due = (invoice) =>\n  invoice.date;"}</Inner></Menu>],
  ["names", "Names in a sentence", <p key="n" className="text-reading m-0 leading-relaxed">Do it as in <RefName sign={<Logo agent="codex" className="text-inherit" />} line>Time zones in the checkout</RefName> with <RefName sign={<Zap size={14} />}>release-notes</RefName>, then look at <Pill>due.ts</Pill> and <Pill tone="gone">Deleted chat</Pill>. <RefName sign={<Logo agent="claude" className="text-inherit" />} after="Needs approval">Red test check</RefName></p>],
  ["together", "How pieces hang in: press the words above", <Together key="t" />],
];

createRoot(document.getElementById("root")!).render(
  <TooltipProvider>
    <main data-zeros-root="" className="bg-bg1 text-fg1 grid min-h-screen grid-cols-[repeat(auto-fill,670px)] gap-6 p-6 font-sans text-sm">
      {PARTS.filter(([name]) => !only || only.includes(name)).map(([name, label, node, width]) => (
        <section key={name}>
          <h2 className="text-fg3 m-0 mb-2 text-xs font-normal">{label} <code>{name}</code></h2>
          <div data-look-part={name} className={cn("bg-bg1 w-full p-4", name === "long" && "zeros-agent-surface h-100", name.endsWith("-low") && "zeros-agent-surface h-60")}>
            <div style={{ width: width ?? 638 }}>{node}</div>
          </div>
        </section>
      ))}
    </main>
  </TooltipProvider>,
);
