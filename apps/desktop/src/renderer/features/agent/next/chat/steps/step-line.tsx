// One step: what was done and what with, in one line. Its sign says how it
// ended, and why comes on pointing at it.

import { useId, type ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { cn } from "@/renderer/shared/ui/cn";
import { ZerosSpinner } from "@/renderer/shared/ui/loading";
import { useSoftAppear } from "@/renderer/shared/ui/motion/soft-motion";
import { LIST_ROW_IN_GROUP, ListRow, ListRowGroup, Tooltip } from "@/renderer/shared/ui/primitives";
import { useFindFold } from "../../../find/find-folds";
import { TOOL_DESCRIPTION_FIT, ToolName, ToolPreview } from "../../../renderers/tool-label";
import { ToolResourceLink } from "../../../renderers/tool-resource-link";
import type { RendererContext } from "../../../renderers/types";
import type { StepIs } from "./step-is";
import { StepFile, StepRefPill, useStepName } from "./step-pills";

/** What changed, in numbers. */
export const StepCounts = ({ added, removed }: { added: number; removed?: number }) => <>
  <span className="text-green-text">+{added}</span>{removed !== undefined && <> <span className="text-red-text">−{removed}</span></>}
</>;

/** The sign of the tool itself. It turns while the step works, and it's red when the step broke. */
export const StepSign = ({ is: { Icon, state }, still }: { is: StepIs; /** Nothing may turn here. */ still?: boolean }) => (
  <span className={cn("relative inline-flex size-3 shrink-0 items-center justify-center", state === "failed" ? "text-red-text" : "text-fg3")} aria-hidden={state === "works" && !still ? undefined : true}>
    {state === "works" && !still ? <ZerosSpinner size={12} variant="glass" label="Working" /> : <Icon className="size-3" />}
  </span>
);

export interface StepLineProps {
  is: StepIs;
  ctx: RendererContext;
  /** This line in find, and by what it opens. */
  findKey: string;
  /** It stands below a line that has the sign already. */
  below?: boolean;
  open?: boolean;
  /** Nothing opens without it. */
  onToggle?: () => void;
  /** It holds several steps, not one. */
  folds?: boolean;
  /** The names of several calls, cut when there is no room. */
  calls?: string;
  counts?: { added: number; removed?: number };
  /** A file it changed opens in Changes. */
  to?: "file" | "changes";
  /** The change, on pointing at the file. */
  preview?: ReactNode;
  /** What stands below it when it's open: a panel, or its steps. */
  children?: ReactNode;
}

export function StepLine({ is, ctx, findKey, below = false, open = false, onToggle, folds = false, calls, counts, to, preview, children }: StepLineProps) {
  const id = useId(), name = useStepName(is.name, is.computer), failed = is.state === "failed";
  const appear = useSoftAppear(!!is.what);
  // The steps below another line find themselves.
  useFindFold({ open: open || !onToggle || folds, reveal: () => onToggle?.(), holds: (target) => target.key === findKey && target.part === "body" });
  const beside = !!(is.files?.length || is.folder || is.refs?.length);
  const label = (
    <ToolName label={name} capped={beside || (!!is.what && !open)} className={cn(failed && below ? "text-red-text" : "text-fg1", is.refs?.length && "shrink-0")} />
  );
  const sign = !below && <StepSign is={is} still={ctx.offline} />;
  const files = is.files?.map((file) => <StepFile key={file} path={file} ctx={ctx} to={to} preview={preview} open={open && !folds} />);
  return (
    <div className="flex min-w-0 flex-col" data-step={is.state} data-find-row={findKey}>
      <ListRowGroup interactive={!!onToggle} onToggle={onToggle}>
        {sign && (is.why ? <Tooltip label={is.why}>{<span className="inline-flex shrink-0">{sign}</span>}</Tooltip> : sign)}
        {name && <WithWhy why={below ? is.why : undefined}>
          {onToggle ? (
            <ListRow data-list-row-disclosure="" className={cn(LIST_ROW_IN_GROUP, "flex", is.refs?.length && "shrink-0")} onClick={onToggle}
              aria-expanded={open} aria-controls={open ? id : undefined} aria-label={spoken(name, is)}>{label}</ListRow>
          ) : <span className={cn("flex min-w-0", is.refs?.length && "shrink-0")}>{label}</span>}
        </WithWhy>}
        {is.why && !onToggle && <span className="sr-only">{is.why}</span>}
        {!name && onToggle && <ListRow data-list-row-disclosure="" className={cn(LIST_ROW_IN_GROUP, "sr-only")} onClick={onToggle} aria-expanded={open} aria-controls={open ? id : undefined} aria-label={spoken("What it read", is)} />}
        {is.files?.length === 1 ? files : is.files && <span className={cn("flex min-w-0 gap-1.5", TOOL_DESCRIPTION_FIT)}>{files}</span>}
        {is.folder && <StepFile path={is.folder} folder ctx={ctx} open={open} />}
        {is.refs?.map((about, index) => <StepRefPill key={about.href ?? about.chatId ?? about.id ?? index} about={about} chatId={ctx.chatId} />)}
        {is.link && <ToolResourceLink uri={is.link.url} label={is.link.text} ctx={ctx} className="text-accent-text text-reading shrink-0 leading-5 hover:underline" />}
        {is.what && !open && <ToolPreview previewRef={appear} found={!onToggle}>{is.what}</ToolPreview>}
        <StepRest is={is} open={open && folds} counts={counts} calls={calls} />
        {folds && (open ? <ChevronDown aria-hidden="true" className="text-fg3 size-3 shrink-0" /> : <ChevronRight aria-hidden="true" className="text-fg3 size-3 shrink-0" />)}
      </ListRowGroup>
      {open && children && (folds
        // On the middle of the sign above.
        ? <div id={id} data-step-below="" className="border-border2 mt-1 mb-1 ml-1.5 flex min-w-0 flex-col border-l pl-4">{children}</div>
        : <div id={id} data-find-body="" className="min-w-0 pt-1 pb-2">{children}</div>)}
    </div>
  );
}

/** Behind the name and its pills: the numbers that are the work itself, and what the person has to do. */
export const StepRest = ({ is, open, counts, calls }: { is: StepIs; open?: boolean; counts?: StepLineProps["counts"]; calls?: string }) => <span className="contents" data-find-skip="">
  {is.more && !open && <span className="text-fg2 shrink-0 text-xs tabular-nums">{is.more}</span>}
  {counts && <span className="text-fg2 shrink-0 text-xs tabular-nums"><StepCounts {...counts} /></span>}
  {is.waits && <span className="text-orange-text shrink-0 text-xs">{is.waits}</span>}
  {calls && !open && <span className={cn("text-fg2 truncate text-xs", TOOL_DESCRIPTION_FIT)}>{calls}</span>}
</span>;

const WithWhy = ({ why, children }: { why?: string; children: ReactNode }) => why ? <Tooltip label={why}><span className="flex min-w-0">{children}</span></Tooltip> : <>{children}</>;

const spoken = (name: string, is: StepIs): string =>
  [name, ...(is.files ?? []).map((file) => file.split("/").pop()), is.what, is.more, is.state === "failed" ? "failed" : undefined, is.why].filter(Boolean).join(", ");
