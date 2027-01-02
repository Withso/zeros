import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/renderer/shared/ui";
import { PILL_METRICS } from "../../composer-editor/pill-views";

/** Under the name while somebody points at it or the caret is on it: what the delete key would take away. */
export const REF_LINE = "underline decoration-1 underline-offset-3";
/** A name in a sentence, in accent and without a ground: as large as the text around it and on the same line. */
export const REF_NAME = cn(PILL_METRICS, "text-accent-text text-reading -mx-px gap-1 border-0 bg-transparent px-0.5 align-baseline leading-5 font-normal");

/**
 * A chat, a workspace, a skill or an agent of Claude in what somebody wrote:
 * its sign and its name. Everything else that is attached is the app's grey
 * Pill, and so is a chat or a workspace in a step of an answer.
 */
export const RefName = ({ sign, line, after, className, children, ...props }: {
  /** 14px. A logo has one colour. */
  sign: ReactNode;
  line?: boolean;
  /** Behind it, such as "Needs approval". */
  after?: ReactNode;
} & ComponentProps<"span">) => (
  <span data-ref-name="" className={cn("group/ref", REF_NAME, className)} {...props}>
    <span aria-hidden="true" className="inline-flex size-4 shrink-0 items-center justify-center">{sign}</span>
    <span className={cn("max-w-64 self-baseline truncate leading-5 group-hover/ref:underline group-hover/ref:decoration-1 group-hover/ref:underline-offset-3", line && REF_LINE)}>{children}</span>
    {after && <span className="text-orange-text shrink-0">{after}</span>}
  </span>
);
