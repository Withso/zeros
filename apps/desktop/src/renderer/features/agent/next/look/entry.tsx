import type { ComponentProps } from "react";
import { cn } from "@/renderer/shared/ui";
import { Input } from "@/renderer/shared/ui/primitives/input";
import { Textarea } from "@/renderer/shared/ui/primitives/textarea";

/** The field somebody writes in: an edge and no ground. While the caret stands in it, the edge is clearer. */
const WRITES = "focus:border-fg3 focus:hover:border-fg3";

interface Named { /** What assistive tech calls it. */ label: string }
export const Entry = ({ label, className, ...props }: Named & ComponentProps<typeof Input>) => <Input aria-label={label} className={cn("bg-transparent", WRITES, className)} {...props} />;
/** The same for more than one line. It grows with what is written. */
export const EntryLines = ({ label, className, ...props }: Named & ComponentProps<typeof Textarea>) => <Textarea aria-label={label} className={cn("min-h-0 bg-transparent", WRITES, className)} {...props} />;
