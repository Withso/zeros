// What a step sent and what came back, in one grey panel without a line. Names
// and values, never the raw data: that is in Copy. Only the words of an error
// are red.

import { useState, type ReactNode } from "react";
import { Globe } from "lucide-react";
import { Surface } from "@/renderer/shared/ui/layout/surface";
import { pillVariants } from "@/renderer/shared/ui/primitives/pill";
import { cn } from "@/renderer/shared/ui/cn";
import { CodeBlockCopyButton } from "@/renderer/shared/ui/primitives/elements/code-block";
import { DiffHoverPreview } from "../../../renderers/diff-hover-preview";
import { FileTag } from "../../../renderers/file-tag";
import { CodeWithGutter } from "../../../renderers/highlighted-code";
import { getLang } from "../../../renderers/syntax";
import { patchSigilCounts } from "../../../renderers/tool-edit";
import { ToolMarkdownResource } from "../../../renderers/tool-markdown-resource";
import type { RendererContext } from "../../../renderers/types";
import { pathOf, type DetailFile, type DetailPart, type DetailSection, type StepDetail } from "./step-detail";
import { StepCounts } from "./step-line";
import { StepFile } from "./step-pills";
import type { StepValue } from "./step-values";

export function StepPanel({ label, detail, raw, ctx, children }: {
  label: string;
  detail?: StepDetail | null;
  /** What Copy gives. */
  raw?: () => string;
  ctx: RendererContext;
  children?: ReactNode;
}) {
  return (
    <div className="group/panel relative min-w-0">
      <Surface kind="frame" data-tool-detail="" role="region" aria-label={label} tabIndex={0}
        className="text-fg1 focus-visible:ring-accent max-h-80 min-w-0 select-text overflow-auto overscroll-contain rounded-lg text-xs focus-visible:ring-1 focus-visible:outline-none">
        {children}
        {detail?.parts.map((part, index) => <Part key={index} part={part} own={detail.parts[0]!.kind === "printed" && detail.parts[0].command === undefined} first={index === 0} ctx={ctx} />)}
        {detail?.cut && <p className="text-fg2 m-0 px-3 pb-2.5 text-xs leading-4.5" data-find-skip="">The rest was cut</p>}
      </Surface>
      {raw && <CodeBlockCopyButton text={raw} label="Copy" className="bg-frame-bg hover:bg-frame-bg-hover absolute top-0.5 right-0.5 opacity-0 group-hover/panel:opacity-100 focus-visible:opacity-100" />}
    </div>
  );
}

function Part({ part, own, first, ctx }: { part: DetailPart; /** A tool of Zeros: only what came back. */ own: boolean; first: boolean; ctx: RendererContext }) {
  const shown = ctx.attachmentImagesActive !== false;
  switch (part.kind) {
    case "printed": return own && !part.error
      ? <pre className="m-0 px-3 py-2.5 font-code text-3xxs leading-4 wrap-anywhere whitespace-pre-wrap">{part.text}</pre>
      : <div className="flex flex-col gap-2 px-3 py-2.5 font-code text-3xxs leading-4">
        {part.command !== undefined && <pre className="m-0 wrap-anywhere whitespace-pre-wrap"><span className="opacity-60">$ </span>{part.command}</pre>}
        {(part.text || part.error) && <pre className="text-fg2 m-0 wrap-anywhere whitespace-pre-wrap">{part.text}{part.text && part.error && !part.text.endsWith("\n") ? "\n" : ""}{part.error && <span className="text-red-text">{part.error}</span>}</pre>}
      </div>;
    // The line above names the file already, except in the middle of what a command printed.
    case "change": return <>
      {!first && <div className="flex items-center gap-2 px-3 pb-2"><StepFile path={part.path} ctx={ctx} to="changes" open /><span className="text-xs tabular-nums" data-find-skip=""><PatchCounts patch={part.patch} /></span></div>}
      <DiffHoverPreview path={part.path} patch={part.patch} embedded />
    </>;
    case "code": return <CodeWithGutter code={part.code} lang={part.path ? getLang(part.path) : "text"} startLine={part.startLine} />;
    case "both": return <div className="flex flex-col gap-2.5 px-3 py-2.5">
      {part.sent && <Section name="Sent" section={part.sent} ctx={ctx} />}
      {part.back && <Section name="Came back" section={part.back} ctx={ctx} />}
    </div>;
    case "pictures": return shown ? <div className="flex flex-col items-start gap-2 px-3 pt-3 pb-3 not-first:pt-0">{part.sources.map((src, index) => <Picture key={index} src={src} />)}</div> : null;
  }
}

function PatchCounts({ patch }: { patch: string }) {
  const counts = patchSigilCounts(patch);
  return counts ? <StepCounts {...counts} /> : null;
}

const CANT_SHOW = "Can’t be shown here";
function Picture({ src }: { src: string }) {
  const [broken, setBroken] = useState<string | null>(null);
  if (broken === src) return <span className="text-fg2 text-xs leading-4.5" data-find-skip="">{CANT_SHOW}</span>;
  return <img alt="What came back" src={src} className="block max-w-full min-w-0 rounded-md" style={{ width: "20rem" }} onError={() => setBroken(src)} />;
}

const Section = ({ name, section, ctx }: { name: string; section: DetailSection; ctx: RendererContext }) => (
  <section className="flex min-w-0 flex-col gap-0.5">
    <span className="text-fg3 text-xs leading-4.5" data-find-skip="">{name}</span>
    {!!section.values?.length && <Values values={section.values} />}
    {section.words && <p className="text-fg1 m-0 text-xs leading-4.5 wrap-anywhere whitespace-pre-wrap">{section.words}</p>}
    {section.lines && <pre className="m-0 font-code text-3xxs leading-4 wrap-anywhere whitespace-pre-wrap">{section.lines}</pre>}
    {!!section.files?.length && <div className="flex flex-wrap gap-1.5 pt-0.5">{section.files.map((file) => <CameBack key={file.uri} file={file} ctx={ctx} />)}</div>}
    {ctx.attachmentImagesActive !== false && section.sounds?.map((src, index) => <audio key={index} controls preload="none" src={src} aria-label="What came back" className="h-9 w-72 max-w-full" />)}
    {section.error && <span className="text-red-text text-xs leading-4.5 wrap-anywhere whitespace-pre-wrap">{section.error}</span>}
    {section.missing && <span className="text-fg2 text-xs leading-4.5" data-find-skip="">{section.missing}</span>}
  </section>
);

const Values = ({ values }: { values: readonly StepValue[] }) => (
  <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-0.5 text-xs leading-4.5">
    {values.map(([name, value], index) => <div key={index} className="contents"><dt className="text-fg2">{name}</dt><dd className="text-fg1 m-0 wrap-anywhere">{value}</dd></div>)}
  </dl>
);

/** A file opens in the app, a document opens with the words that came with it, a page in the browser. */
function CameBack({ file, ctx }: { file: DetailFile; ctx: RendererContext }) {
  const path = pathOf(file);
  if (file.text !== undefined) return <ToolMarkdownResource label={file.label} text={file.text} active={ctx.attachmentImagesActive !== false} trigger={<FileTag name={file.label} />} />;
  if (path) return <StepFile path={path} ctx={ctx} open />;
  const inside = <><Globe /><span className="min-w-0 truncate">{file.label}</span></>, look = cn(pillVariants(), "max-w-[440px] min-w-0");
  if (!/^https?:\/\//i.test(file.uri)) return <span data-find-part="" className={look}>{inside}</span>;
  return <a data-find-part="" href={file.uri} target="_blank" rel="noopener noreferrer" className={look}
    onClick={(event) => { if (ctx.openPreviewUrl?.(file.uri) || ctx.openPrUrl?.(file.uri)) event.preventDefault(); }}>{inside}</a>;
}
