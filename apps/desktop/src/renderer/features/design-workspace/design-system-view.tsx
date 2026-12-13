// ============================================
// COMPONENT: DesignSystemView
// PURPOSE: The Design system view of the Design tab: reads the directory's
//          design-system folder and shows its overview, token scales with a
//          value per theme and a usage note, type styles, component cards
//          (README and a static preview) and files. Changes go through the
//          agent; with no folder yet it offers "Set up from this repo".
// USED IN: DesignWorkspaceColumn
// ============================================

import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, BookOpen, Component, FileText, RefreshCw, Sparkles, X } from "lucide-react";

import { renderMarkdown } from "../agent/markdown";
import { Button, IconButton, ListRow, Tile, Tooltip } from "../../shared/ui/primitives";
import { EmptyState, EmptyStateError } from "../../shared/ui/layout/empty-state";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import { cn } from "../../shared/ui/cn";
import { designSystemChangeBrief, designSystemSetupBrief, type DesignAgentBrief } from "./design-agent-brief";
import {
  designSystemPaths,
  designSystemTokenValue,
  type DesignSystemComponentEntry,
  type DesignSystemTokenSection,
  type DesignSystemTokens,
  type DesignSystemTypography,
} from "./design-system-files";
import { useDesignSystem, useDesignSystemComponent } from "./use-design-system";

type ViewSection = { id: string; label: string };

/** A value the view may paint: a colour with no image, URL or reference. */
export function designSystemSwatch(value: string | null): string | null {
  if (!value || /url\(|image|var\(|expression/i.test(value)) return null;
  return typeof CSS !== "undefined" && CSS.supports("color", value) ? value : null;
}

/** A static preview never runs script or reaches the network. */
const PREVIEW_POLICY =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:\">";

export function designSystemPreviewDocument(preview: string, sharedCss: string | null): string {
  const css = sharedCss ? `<style>${sharedCss.replace(/<\/style/gi, "<\\/style")}</style>` : "";
  // The policy has to be the first thing in the head, so the preview's own
  // doctype moves ahead of it.
  // Link hints (dns-prefetch, preconnect) are outside the policy's reach.
  const markup = preview.replace(/<!doctype[^>]*>/gi, "").replace(/<link\b[^>]*>/gi, "");
  return `<!doctype html>${PREVIEW_POLICY}${css}${markup}`;
}

/** The preview's own height hint, `@dsCard … height=150`, bounded. */
export function designSystemPreviewHeight(preview: string): number {
  const hint = /@dsCard[^>]*?\bheight=(\d+)/.exec(preview.slice(0, 500));
  const height = hint ? Number(hint[1]) : 160;
  return Math.min(480, Math.max(80, height));
}

function viewSections(tokens: DesignSystemTokens): ViewSection[] {
  return [
    { id: "overview", label: "Overview" },
    ...tokens.sections.filter((section) => section.kind === "color").map(({ id, label }) => ({ id, label })),
    ...(tokens.typography ? [{ id: "typography", label: "Typography" }] : []),
    ...tokens.sections.filter((section) => section.kind !== "color").map(({ id, label }) => ({ id, label })),
    ...(tokens.components.length ? [{ id: "components", label: "Components" }] : []),
    { id: "files", label: "Files" },
  ];
}

export function DesignSystemView({
  workspaceId,
  folder,
  directory,
  active,
  revision,
  onClose,
  onAskAgent,
  onOpenFile,
}: {
  workspaceId: string | null;
  folder: string | null;
  /** The Design directory, relative to the checkout. */
  directory: string | null;
  active: boolean;
  /** Changes when the directory's files change on disk. */
  revision: unknown;
  onClose: () => void;
  onAskAgent: (brief: DesignAgentBrief) => void;
  onOpenFile?: (path: string) => void;
}) {
  const system = useDesignSystem(folder, directory, active, revision);
  const [sectionId, setSectionId] = useState("overview");
  const [componentName, setComponentName] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const read = system.read;
  const tokens = read.status === "ready" ? read.tokens : null;
  const sections = useMemo(() => (tokens ? viewSections(tokens) : []), [tokens]);
  const shownSection = sections.some((section) => section.id === sectionId) ? sectionId : "overview";

  useEffect(() => {
    if (active) rootRef.current?.focus({ preventScroll: true });
  }, [active]);

  const ask = (brief: DesignAgentBrief) => onAskAgent(brief);
  const setUp = (existing: boolean) => directory && ask(designSystemSetupBrief(directory, existing));
  const paths = directory ? designSystemPaths(directory) : null;

  let body: React.ReactNode;
  if (!directory || read.status === "loading") {
    body = (
      <div aria-busy="true" aria-label="Loading design system" className="flex flex-col gap-3 p-6">
        <SkeletonLine className="w-40" />
        <SkeletonLine className="w-72" />
        <SkeletonLine className="w-56" />
      </div>
    );
  } else if (read.status === "missing") {
    body = (
      <EmptyState
        icon={BookOpen}
        title="No design system yet"
        action={<Button variant="primary" onClick={() => setUp(false)} disabled={!active}><Sparkles aria-hidden />Set up from this repo</Button>}
      >
        An agent reads your tokens and components.
      </EmptyState>
    );
  } else if (read.status === "invalid" || read.status === "error") {
    body = (
      <EmptyState
        icon={BookOpen}
        title="Couldn't read the design system"
        error={read.status === "error" ? read.message : "tokens.json isn't a design system file."}
        action={
          read.status === "error"
            ? <Button onClick={system.reload} disabled={!active}><RefreshCw aria-hidden />Try again</Button>
            : <Button onClick={() => setUp(true)} disabled={!active}><Sparkles aria-hidden />Ask agent to fix</Button>
        }
      >
        {paths?.tokens}
      </EmptyState>
    );
  } else if (tokens && directory) {
    body = (
      <DesignSystemSectionBody
        sectionId={shownSection}
        tokens={tokens}
        readme={read.status === "ready" ? read.readme : null}
        directory={directory}
        folder={folder}
        revision={revision}
        componentName={componentName}
        onComponent={setComponentName}
        onAsk={ask}
        onOpenFile={onOpenFile}
        active={active}
      />
    );
  }

  const shownLabel = sections.find((section) => section.id === shownSection)?.label ?? "Design system";
  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      role="region"
      aria-label="Design system"
      data-design-system-view=""
      data-design-system-workspace={workspaceId ?? undefined}
      data-design-system-status={read.status}
      className="bg-bg1 absolute inset-0 z-2 flex min-h-0 min-w-0 outline-none"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        if (componentName) setComponentName(null);
        else onClose();
      }}
    >
      {tokens ? (
        <nav aria-label="Design system sections" className="border-border1 flex w-52 shrink-0 flex-col overflow-y-auto border-r py-2">
          <div className="text-fg3 truncate px-3 pb-1 text-3xxs leading-4">{tokens.name ?? "Design system"}</div>
          {sections.map((section) => (
            <ListRow
              key={section.id}
              variant="panel"
              data-design-system-section={section.id}
              aria-current={section.id === shownSection ? "page" : undefined}
              aria-pressed={section.id === shownSection}
              onClick={() => {
                setSectionId(section.id);
                setComponentName(null);
              }}
            >
              <span className="truncate">{section.label}</span>
            </ListRow>
          ))}
        </nav>
      ) : null}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="border-border1 flex h-10 shrink-0 items-center gap-1 border-b px-3">
          <h2 className="text-fg1 m-0 min-w-0 flex-1 truncate text-xs font-medium">{tokens ? shownLabel : "Design system"}</h2>
          {tokens && directory ? (
            <>
              <Button
                variant="ghost"
                disabled={!active}
                data-design-system-change=""
                onClick={() => ask(designSystemChangeBrief({ directory, section: componentName ? "Components" : shownLabel, item: componentName ?? undefined }))}
              >
                <Sparkles aria-hidden />Ask agent to change
              </Button>
              <Tooltip label="Update from this repo" side="bottom">
                <IconButton label="Update from this repo" size="standard" disabled={!active} onClick={() => setUp(true)}>
                  <RefreshCw aria-hidden />
                </IconButton>
              </Tooltip>
            </>
          ) : null}
          <Tooltip label="Back to canvas" shortcut="Esc" side="bottom">
            <IconButton label="Close design system" size="standard" data-design-system-close="" onClick={onClose}>
              <X aria-hidden />
            </IconButton>
          </Tooltip>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto" aria-busy={system.refreshing || undefined}>{body}</div>
      </div>
    </div>
  );
}

function DesignSystemSectionBody({
  sectionId,
  tokens,
  readme,
  directory,
  folder,
  revision,
  componentName,
  onComponent,
  onAsk,
  onOpenFile,
  active,
}: {
  sectionId: string;
  tokens: DesignSystemTokens;
  readme: string | null;
  directory: string;
  folder: string | null;
  revision: unknown;
  componentName: string | null;
  onComponent: (name: string | null) => void;
  onAsk: (brief: DesignAgentBrief) => void;
  onOpenFile?: (path: string) => void;
  active: boolean;
}) {
  if (sectionId === "overview")
    return <DesignSystemOverview tokens={tokens} readme={readme} base={designSystemPaths(directory).root} onOpenFile={onOpenFile} />;
  if (sectionId === "typography" && tokens.typography) return <DesignSystemTypographyView typography={tokens.typography} />;
  if (sectionId === "components") {
    const entry = componentName ? tokens.components.find((component) => component.name === componentName) : null;
    return entry ? (
      <DesignSystemComponentDetail
        entry={entry}
        folder={folder}
        directory={directory}
        revision={revision}
        onBack={() => onComponent(null)}
        onOpenFile={onOpenFile}
      />
    ) : (
      <div className="grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-3 p-6">
        {tokens.components.map((component) => (
          <Tile
            key={component.name}
            data-design-system-component={component.name}
            className="flex min-w-0 flex-col items-start gap-1 p-3"
            onClick={() => onComponent(component.name)}
          >
            <span className="text-fg1 flex items-center gap-1.5 text-xs font-medium"><Component className="text-fg3 size-3.5" aria-hidden />{component.name}</span>
            {component.source ? <span className="text-fg3 w-full truncate font-mono text-3xxs leading-4">{component.source}</span> : null}
          </Tile>
        ))}
      </div>
    );
  }
  if (sectionId === "files") return <DesignSystemFiles tokens={tokens} directory={directory} onOpenFile={onOpenFile} />;
  const section = tokens.sections.find((candidate) => candidate.id === sectionId);
  return section ? <DesignSystemTokenTable section={section} directory={directory} onAsk={onAsk} active={active} /> : null;
}

/** A README's relative link as a checkout path, or null when it is not one. */
export function designSystemLinkPath(base: string, href: string): string | null {
  const target = href.split(/[?#]/, 1)[0];
  if (!target || target.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(target)) return null;
  const parts: string[] = base.split("/").filter(Boolean);
  for (const part of decodeURIComponentSafe(target).split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  return parts.join("/") || null;
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** README text as the chat renders documents: the scope attribute applies the
 * document styles. `html` comes from renderMarkdown, which sanitises it with
 * DOMPurify and drops images. */
function DesignSystemMarkdown({ html, base, onOpenFile }: { html: string; base: string; onOpenFile?: (path: string) => void }) {
  return (
    <div
      data-zeros-root=""
      onClick={(event) => {
        const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[data-local-link]") : null;
        if (!link) return;
        // A file link opens in Files; it never loads in a window.
        event.preventDefault();
        const path = designSystemLinkPath(base, link.getAttribute("href") ?? "");
        if (path) onOpenFile?.(path);
      }}
    >
      <div className="zeros-agent-md zeros-agent-md--document text-reading select-text" dangerouslySetInnerHTML={{ __html: html }} />
    </div>
  );
}

function DesignSystemOverview({
  tokens,
  readme,
  base,
  onOpenFile,
}: {
  tokens: DesignSystemTokens;
  readme: string | null;
  base: string;
  onOpenFile?: (path: string) => void;
}) {
  const html = useMemo(() => (readme ? renderMarkdown(readme, { images: false }) : ""), [readme]);
  const count = tokens.sections.reduce((total, section) => total + section.tokens.length, 0);
  return (
    <div className="flex max-w-3xl flex-col gap-4 p-6">
      <p className="text-fg2 m-0 text-xs" data-design-system-summary="">
        {count} tokens · {tokens.typography?.styles.length ?? 0} type styles · {tokens.components.length} components
      </p>
      {html ? <DesignSystemMarkdown html={html} base={base} onOpenFile={onOpenFile} /> : null}
      {tokens.sourcePaths.length ? (
        <div className="flex flex-col gap-1">
          <h3 className="text-fg2 m-0 text-3xxs leading-4 font-medium">Set up from</h3>
          {tokens.sourcePaths.map((path) => <span key={path} className="text-fg3 truncate font-mono text-3xxs leading-4">{path}</span>)}
        </div>
      ) : null}
    </div>
  );
}

function DesignSystemTokenTable({
  section,
  directory,
  onAsk,
  active,
}: {
  section: DesignSystemTokenSection;
  directory: string;
  onAsk: (brief: DesignAgentBrief) => void;
  active: boolean;
}) {
  const themes = section.themes.length ? section.themes : [{ id: "default", name: "Value" }];
  const themed = section.themes.length > 0;
  return (
    <div className="flex flex-col p-6 pt-4" data-design-system-table={section.id}>
      {section.note ? <p className="text-fg2 m-0 mb-3 max-w-3xl text-xs">{section.note}</p> : null}
      <div role="table" aria-label={section.label} className="flex flex-col">
        <div role="row" className="border-border1 text-fg3 flex gap-4 border-b pb-1.5 text-3xxs leading-4">
          <span role="columnheader" className="w-44 shrink-0">Name</span>
          {themes.map((theme) => <span role="columnheader" key={theme.id} className="w-40 shrink-0">{theme.name}</span>)}
          <span role="columnheader" className="min-w-0 flex-1">Usage</span>
        </div>
        {section.tokens.map((token) => (
          <div
            role="row"
            key={token.name}
            data-design-system-token={token.name}
            className="group border-border1 flex min-h-9 items-center gap-4 border-b py-1.5 text-xs"
          >
            <span role="cell" className="text-fg1 w-44 shrink-0 truncate font-mono text-3xxs leading-4">{token.name}</span>
            {themes.map((theme) => {
              const { value, inheritedFrom } = designSystemTokenValue(token, themed ? theme.id : null, section.themes);
              const swatch = section.kind === "color" ? designSystemSwatch(value) : null;
              return (
                <span role="cell" key={theme.id} className="flex w-40 shrink-0 items-center gap-2">
                  {section.kind === "color" ? (
                    <span
                      aria-hidden
                      className="border-border2 size-4 shrink-0 rounded-sm border"
                      style={swatch ? { background: swatch } : undefined}
                    />
                  ) : null}
                  <span className={cn("min-w-0 truncate font-mono text-3xxs leading-4", inheritedFrom ? "text-fg3" : "text-fg2")}>
                    {inheritedFrom ? `Inherits ${inheritedFrom}` : value ?? "—"}
                  </span>
                </span>
              );
            })}
            <span role="cell" className="text-fg2 min-w-0 flex-1 text-3xxs leading-4">{token.usage ?? ""}</span>
            <Tooltip label="Ask agent to change" side="left">
              <IconButton
                label={`Ask agent to change ${token.name}`}
                size="compact"
                disabled={!active}
                className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100"
                onClick={() => onAsk(designSystemChangeBrief({ directory, section: section.label, item: token.name }))}
              >
                <Sparkles aria-hidden />
              </IconButton>
            </Tooltip>
          </div>
        ))}
      </div>
    </div>
  );
}

function DesignSystemTypographyView({ typography }: { typography: DesignSystemTypography }) {
  const supports = (property: string, value: string | null) =>
    value && !/url\(|var\(/i.test(value) && typeof CSS !== "undefined" && CSS.supports(property, value) ? value : undefined;
  return (
    <div className="flex flex-col p-6 pt-4">
      {typography.styles.map((style, index) => {
        const family = style.family && Object.hasOwn(typography.families, style.family) ? typography.families[style.family] : style.family;
        return (
          <div key={index} data-design-system-type={style.name} className="border-border1 flex items-baseline gap-4 border-b py-3">
            <div className="flex w-44 shrink-0 flex-col">
              <span className="text-fg1 font-mono text-3xxs leading-4">{style.name}</span>
              <span className="text-fg3 text-3xxs leading-4">
                {[style.group, style.fontSize, style.fontWeight].filter(Boolean).join(" · ")}
              </span>
            </div>
            <span
              className="text-fg1 min-w-0 flex-1 truncate"
              style={{
                fontFamily: supports("font-family", family),
                // Samples stay readable whatever size the file names.
                fontSize: supports("font-size", style.fontSize) && `min(${style.fontSize}, 4rem)`,
                fontWeight: supports("font-weight", style.fontWeight),
                lineHeight: supports("line-height", style.lineHeight),
              }}
            >
              {style.sample ?? style.name}
            </span>
            <span className="text-fg2 w-72 shrink-0 text-3xxs leading-4">{style.usage ?? ""}</span>
          </div>
        );
      })}
    </div>
  );
}

function DesignSystemComponentDetail({
  entry,
  folder,
  directory,
  revision,
  onBack,
  onOpenFile,
}: {
  entry: DesignSystemComponentEntry;
  folder: string | null;
  directory: string;
  revision: unknown;
  onBack: () => void;
  onOpenFile?: (path: string) => void;
}) {
  const files = useDesignSystemComponent(folder, directory, entry.name, revision);
  const html = useMemo(() => (files?.readme ? renderMarkdown(files.readme, { images: false }) : ""), [files?.readme]);
  return (
    <div className="flex max-w-4xl flex-col gap-4 p-6 pt-4" data-design-system-component-detail={entry.name}>
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="compact" onClick={onBack}><ArrowLeft aria-hidden />Components</Button>
        {entry.source ? <span className="text-fg3 min-w-0 truncate font-mono text-3xxs leading-4">{entry.source}</span> : null}
      </div>
      {!files ? (
        <div aria-busy="true" aria-label={`Loading ${entry.name}`} className="flex flex-col gap-3">
          <SkeletonLine className="w-48" />
          <SkeletonLine className="w-80" />
        </div>
      ) : (
        <>
          {files.preview ? (
            <iframe
              title={`${entry.name} preview`}
              data-design-system-preview=""
              sandbox=""
              referrerPolicy="no-referrer"
              // A static picture: a click inside could follow a link out of the policy.
              className="border-border1 bg-bg1 pointer-events-none w-full rounded-lg border"
              style={{ height: designSystemPreviewHeight(files.preview) }}
              srcDoc={designSystemPreviewDocument(files.preview, files.css)}
            />
          ) : null}
          {html ? (
            <DesignSystemMarkdown
              html={html}
              base={`${designSystemPaths(directory).root}/components/${entry.name}`}
              onOpenFile={onOpenFile}
            />
          ) : files.error ? (
            <EmptyStateError>{files.error}</EmptyStateError>
          ) : !files.preview ? (
            <p className="text-fg2 m-0 text-xs">No README or preview for this component yet.</p>
          ) : null}
        </>
      )}
    </div>
  );
}

function DesignSystemFiles({
  tokens,
  directory,
  onOpenFile,
}: {
  tokens: DesignSystemTokens;
  directory: string;
  onOpenFile?: (path: string) => void;
}) {
  const paths = designSystemPaths(directory);
  const files = [
    paths.readme,
    paths.tokens,
    paths.previewCss,
    ...tokens.components.flatMap((component) => [paths.componentReadme(component.name), paths.componentPreview(component.name)]),
  ];
  return (
    <div className="flex flex-col py-2">
      {files.map((path) => (
        <ListRow
          key={path}
          variant="panel"
          data-design-system-file={path}
          disabled={!onOpenFile}
          onClick={() => onOpenFile?.(path)}
        >
          <FileText className="text-fg3 size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 truncate font-mono">{path.slice(paths.root.length + 1)}</span>
        </ListRow>
      ))}
    </div>
  );
}
