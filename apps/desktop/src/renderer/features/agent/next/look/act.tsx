import { forwardRef, type ComponentType, type ReactNode } from "react";
import { CornerDownLeft, TriangleAlert } from "lucide-react";
import { Button, cn } from "@/renderer/shared/ui";
import type { ButtonProps } from "@/renderer/shared/ui/primitives/button";
import { AgentIcon } from "../../agent-icon";

/** The quiet ground on pointing. It comes from the surface below it; the chat itself names none. */
export const POINT = "hover:bg-(--surface-hover,var(--bg1-hover))";

/** A word as a button. In one notice at most one is in accent, the second is grey. Red only for what deletes. */
export const Act = forwardRef<HTMLButtonElement, Omit<ButtonProps, "variant" | "size"> & { tone?: "accent" | "grey" | "red" }>(
  ({ tone = "accent", className, ...props }, ref) => (
    <Button ref={ref} type="button" size="compact" variant={tone === "accent" ? "accent" : "ghost"} data-act={tone}
      className={cn(POINT, tone === "grey" && "text-fg2", tone === "red" && "text-red-text hover:text-red-text", className)} {...props} />
  ),
);
Act.displayName = "Act";

/** What a button of a notice or a card says and does. */
export interface Action {
  label: string;
  onClick: () => void;
  /** It can't be pressed now. */
  disabled?: boolean;
  busy?: boolean;
}
export const ActionButton = ({ action, tone }: { action: Action; tone?: "accent" | "grey" | "red" }) => (
  <Act tone={tone} onClick={action.onClick} disabled={action.disabled} loading={action.busy}>{action.label}</Act>
);

/** An agent's logo in one grey. */
export const Logo = ({ agent, size = 14, className }: { agent: string; size?: number; className?: string }) => (
  <AgentIcon agentId={agent} iconUrl={null} size={size} monochrome className={cn("text-fg2 shrink-0", className)} />
);

/** What stands before a title: an agent's logo, or a sign. Without either, the sign for something that went wrong. */
export interface SignOf {
  agent?: string;
  sign?: ComponentType<{ size?: number | string }>;
  /** Any other sign, such as a moving one. */
  icon?: ReactNode;
  /** Something broke. */
  red?: boolean;
}
export const Sign = ({ agent, sign: Icon = TriangleAlert, icon, red }: SignOf) => (
  <span aria-hidden="true" className={cn("flex h-4.5 w-3.5 shrink-0 items-center justify-center", red ? "text-red-text" : "text-fg2")}>
    {icon ?? (agent ? <Logo agent={agent} /> : <Icon size={14} />)}
  </span>
);

/** The key at the end of the answer that Enter gives. */
export const EnterSign = () => (
  <span aria-hidden="true" className="text-fg2 flex h-4.5 shrink-0 items-center"><CornerDownLeft size={12} /></span>
);
