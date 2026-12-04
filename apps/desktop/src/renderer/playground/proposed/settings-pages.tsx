// Proposed Settings and Customize pages, written against the visual language
// draft. Copy is real Zeros copy, rewritten by the content rules.
import * as React from "react";
import {
  Bell, Blocks, Bot, Box, Brain, Building2, FlaskConical, FolderGit2, GitBranch, Globe, HardDrive, KeyRound,
  Monitor, MousePointer2, Palette, Plug, Settings2, Smartphone, SquareTerminal, User, Users,
} from "lucide-react";
import { Switch } from "@/renderer/shared/ui/primitives/switch";
import {
  PageHeader, Row, Section, SettingsShell, StatusDot, TextAction, ValueButton, type NavGroup,
} from "./settings-kit";

export const PROPOSED_NAV: NavGroup[] = [
  { label: "Personal", items: [
    { id: "general", label: "General", icon: Settings2 },
    { id: "appearance", label: "Appearance", icon: Palette },
    { id: "notifications", label: "Notifications", icon: Bell },
    { id: "account", label: "Account", icon: User },
  ] },
  { label: "Agents", items: [
    { id: "agents", label: "Agents", icon: Bot },
    { id: "models", label: "Models", icon: Brain },
    { id: "capabilities", label: "Capabilities", icon: Blocks },
    { id: "browser", label: "Browser", icon: Globe },
    { id: "simulators", label: "Simulators", icon: Smartphone },
    { id: "terminal", label: "Terminal agents", icon: SquareTerminal },
    { id: "computer", label: "Computer use", icon: MousePointer2 },
  ] },
  { label: "Workspace", items: [
    { id: "environment", label: "Environment", icon: KeyRound },
    { id: "git", label: "Git & PR", icon: GitBranch },
    { id: "cloud", label: "Cloud computer", icon: Box },
    { id: "storage", label: "Local storage", icon: HardDrive },
  ] },
  { label: "Acme", items: [
    { id: "org", label: "General", icon: Building2 },
    { id: "connections", label: "Connections", icon: Plug },
    { id: "members", label: "Members", icon: Users },
  ] },
  { label: "Repositories", items: [
    { id: "repo-zeros-app", label: "zeros-app", icon: FolderGit2 },
    { id: "repo-marketing", label: "marketing-site", icon: FolderGit2 },
  ] },
  { items: [{ id: "experimental", label: "Experimental", icon: FlaskConical }], quiet: true },
];

const on = <Switch defaultChecked aria-label="On" />;
const off = <Switch aria-label="Off" />;

export function ProposedGeneral({ ground, longHints }: { ground?: "bg1" | "bg1-raised"; longHints?: boolean }) {
  return (
    <SettingsShell groups={PROPOSED_NAV} active="general" ground={ground}>
      <PageHeader title="General" />
      <Section title="Agents">
        <Row label="Follow-up messages" hint={longHints ? "Queue messages, or steer mid-turn with ⌘↵." : "Steer mid-turn with ⌘↵"}
          control={<ValueButton>Queue</ValueButton>} />
        <Row label="In-between messages" hint={longHints ? "When off, they fold into the working group with the tool calls." : "Fold into tool calls when off"} control={on} hintWraps={longHints} />
        <Row label="Agent notifications" hint={longHints ? "Get a Mac notification when an agent finishes or needs your approval." : undefined} control={on} hintWraps={longHints} />
      </Section>
      <Section title="This Mac">
        <Row label="Keep awake while agents run" hint="Pauses below 10% battery" control={off} />
        <Row label="Restart on update" hint={longHints ? "Restarts to install updates after 10 minutes away." : "After 10 min away"} control={off} />
        <Row label="Early updates" hint={longHints ? "Update this app to each release before it reaches everyone. Turning this off keeps the current version until a newer release." : "Get each release first"} control={on} hintWraps={longHints} />
        <Row label="Terminal history" hint="Saved on this Mac" control={<TextAction>Clear</TextAction>} />
      </Section>
      <Section title="Dashboard">
        <Row label="Hidden workspaces" hint="Show in the Archived list" control={off} />
        <Row label="Memory in sidebar" control={on} />
      </Section>
    </SettingsShell>
  );
}

export function ProposedModels() {
  return (
    <SettingsShell groups={PROPOSED_NAV} active="models">
      <PageHeader title="Models" scope={<ValueButton icon={<User className="text-fg3 size-3.5" strokeWidth={1.5} />}>Personal</ValueButton>} />
      <Section title="Defaults">
        <Row label="Model" control={<ValueButton>Opus 5.5</ValueButton>} />
        <Row label="Effort" control={<ValueButton>High</ValueButton>} />
        <Row label="Fast model" hint="Titles, summaries and commit messages" control={<ValueButton>Haiku 5.5</ValueButton>} />
      </Section>
      <Section title="Providers" aside={<TextAction tone="accent">Add provider</TextAction>}>
        <Row label={<span className="flex items-center gap-2"><StatusDot tone="green" />Claude</span>} hint="Signed in · Max plan" chevron />
        <Row label={<span className="flex items-center gap-2"><StatusDot tone="green" />Codex</span>} hint="Signed in · API key" chevron />
        <Row label={<span className="flex items-center gap-2"><StatusDot tone="yellow" />Cursor</span>} hint="Sign-in expired" control={<TextAction tone="accent">Sign in</TextAction>} />
        <Row label={<span className="flex items-center gap-2"><StatusDot tone="idle" />OpenCode</span>} hint="Not connected" control={<TextAction>Connect</TextAction>} />
      </Section>
    </SettingsShell>
  );
}

export function ProposedRepository() {
  return (
    <SettingsShell groups={PROPOSED_NAV} active="repo-zeros-app">
      <PageHeader title="zeros-app" back="Repositories"
        scope={<span className="text-fg3 flex items-center gap-1.5 text-3xxs"><Monitor className="size-3.5" strokeWidth={1.5} />This Mac · ~/code/zeros-app</span>} />
      <Section title="Agents">
        <Row label="Model" control={<ValueButton>Opus 5.5</ValueButton>} origin="From Personal" />
        <Row label="Effort" control={<ValueButton>Max</ValueButton>} origin="Override" />
        <Row label="Browser for agents" control={on} origin="Override" />
      </Section>
      <Section title="Workspaces">
        <Row label="Base branch" control={<ValueButton>main</ValueButton>} />
        <Row label="Worktree folder" control={<span className="text-fg2 font-mono text-3xxs">~/zeros/worktrees</span>} />
        <Row label="Env files" hint="Copied once. Existing files are kept." control={<span className="text-fg3 text-3xxs tabular-nums">3 / 16</span>} chevron />
        <Row label="Setup script" hint="pnpm install" chevron />
      </Section>
      <Section title="Advanced · 2 overrides">
        <Row label="Run scripts in parallel" control={off} />
        <Row label="Reset all overrides" control={<TextAction tone="red">Reset</TextAction>} />
      </Section>
    </SettingsShell>
  );
}

export function ProposedCapabilities({ standalone, title = "Capabilities" }: { standalone?: boolean; title?: string }) {
  const body = (
    <>
      <PageHeader title={title}
        scope={<ValueButton icon={<User className="text-fg3 size-3.5" strokeWidth={1.5} />}>Personal</ValueButton>} />
      <Section title="MCP servers" aside={<TextAction tone="accent">Add server</TextAction>}>
        <Row label={<span className="flex items-center gap-2"><StatusDot tone="green" />linear</span>} hint="24 tools · OAuth" chevron />
        <Row label={<span className="flex items-center gap-2"><StatusDot tone="green" />github</span>} hint="npx @example/github-mcp" chevron />
        <Row label={<span className="flex items-center gap-2"><StatusDot tone="red" />postgres</span>} hint="Couldn't start · Retry" chevron />
      </Section>
      <Section title="Skills" aside={<TextAction tone="accent">New skill</TextAction>}>
        <Row label="release-notes" hint="Draft release notes from merged PRs" chevron />
        <Row label="design-review" hint="Review a UI change against the visual language" chevron />
        <Row label="db-migrations" hint="Write forward-only migrations" chevron />
      </Section>
      <Section title="From zeros-app" aside={<span className="text-fg3 text-3xxs">Repository</span>}>
        <Row label="playwright" hint="MCP server · .zeros/settings.toml" origin="Repository" chevron />
      </Section>
    </>
  );
  if (standalone) return body;
  return <SettingsShell groups={PROPOSED_NAV} active="capabilities">{body}</SettingsShell>;
}

/** Option B: Customize stays its own page, on the same template as Settings. */
export const CUSTOMIZE_NAV: NavGroup[] = [
  { label: "Customize", items: [
    { id: "mcp", label: "MCP servers", icon: Plug },
    { id: "skills", label: "Skills", icon: Blocks },
    { id: "subagents", label: "Subagents", icon: Bot },
    { id: "commands", label: "Commands", icon: SquareTerminal },
  ] },
  { label: "Repositories", items: [
    { id: "repo-zeros-app", label: "zeros-app", icon: FolderGit2 },
    { id: "repo-marketing", label: "marketing-site", icon: FolderGit2 },
  ] },
];

export function ProposedCustomizePage() {
  return (
    <SettingsShell groups={CUSTOMIZE_NAV} active="mcp">
      <ProposedCapabilities standalone title="Customize" />
    </SettingsShell>
  );
}
