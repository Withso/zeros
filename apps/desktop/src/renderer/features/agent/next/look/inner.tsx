import type { ReactNode } from "react";
import { Globe } from "lucide-react";
import { cn } from "@/renderer/shared/ui";
import { Surface } from "@/renderer/shared/ui/layout/surface";
import { FileTypeIcon } from "../../composer-editor/file-type-icon";

/** The ground for the one thing somebody reads: a command, a file, a website, a plan, an agent's own words.
 *  code: only for a command, code or a program's raw message, "small" for a look into a file. A single sentence gets none, it is a grey line. */
export const Inner = ({ children, code, className }: { children: ReactNode; code?: boolean | "small"; className?: string }) => (
  <Surface kind="canvas" data-look="inner" className={cn("text-fg1 min-w-0 rounded-lg px-2 py-1.5 text-xs leading-4.5 wrap-anywhere", code && "font-code whitespace-pre-wrap", code === "small" && "text-3xxs leading-4.5", className)}>{children}</Surface>
);

/** The same in the frame around the box: as wide as the box, and its text starts where the text of the box starts. A command is a little smaller there. */
export const Thing = ({ className, code, ...props }: Parameters<typeof Inner>[0]) => (
  <Inner code={code} className={cn("border-x border-transparent px-3.5 py-2", code && "text-3xxs leading-4", className)} {...props} />
);

/** A website: its sign and its address without https:// */
export const Site = ({ at, icon }: { at: string; icon?: ReactNode }) => (
  <span className="flex min-w-0 items-center gap-2">
    <span aria-hidden="true" className="text-fg2 flex size-3.5 shrink-0 items-center justify-center">{icon ?? <Globe size={14} />}</span>
    <span className="min-w-0 truncate" title={at}>{at.replace(/^https?:\/\//, "")}</span>
  </span>
);

/** A file: its sign, its name, its folder. end: what stands at the right, such as +12 -3 */
export const Doc = ({ name, where, end }: { name: string; where?: string; end?: ReactNode }) => (
  <span className="flex min-w-0 items-center gap-2">
    <FileTypeIcon name={name} kind="file" size={14} className="shrink-0" />
    <span className="min-w-0 truncate">{name}</span>
    <span className="text-fg2 min-w-0 flex-1 truncate">{where}</span>
    {end}
  </span>
);
