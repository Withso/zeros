import { TriangleAlert, X } from "lucide-react";
import { cn } from "@/renderer/shared/ui/cn";
import { FLOATING_SURFACE } from "@/renderer/shared/ui/layout/surface";
import { MENU_SURFACE_RADIUS } from "@/renderer/shared/ui/menu-surface";
import { Button } from "@/renderer/shared/ui/primitives/button";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { mcpChatToastCopy, type McpChatToast } from "./mcp-chat-toasts-model";

/** A chat's MCP toasts (Cust-MCP-Chat #2, #5; Scope-2 #4): the floating toast
 * surface as one row, its text wrapping in a narrow column. Announced
 * politely; they never take focus. */
export function McpChatToastList({ toasts, canAct, onAction, onDismiss, className }: {
  toasts: readonly McpChatToast[];
  /** False hides the action, as for a server only an admin can add back. */
  canAct: (toast: McpChatToast) => boolean;
  onAction: (toast: McpChatToast) => void;
  onDismiss: (toast: McpChatToast) => void;
  className?: string;
}) {
  return (
    <div role="status" aria-live="polite" data-mcp-chat-toasts=""
      className={cn("pointer-events-none flex flex-col items-center gap-2", className)}>
      {toasts.map((toast) => {
        const { text, action } = mcpChatToastCopy(toast);
        return (
          <div key={toast.key} data-mcp-chat-toast={toast.reason}
            className={cn(
              "border-border2 text-fg2 pointer-events-auto flex max-w-full items-center gap-2 border py-1 pr-1 pl-3 text-xs leading-4.5 shadow-[var(--shadow-dropdown)]",
              FLOATING_SURFACE,
              MENU_SURFACE_RADIUS,
            )}>
            <TriangleAlert className="text-yellow-text size-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 py-1 break-words">{text}</span>
            {action && canAct(toast) && (
              <Button type="button" variant="ghost" size="compact" className="text-fg1 shrink-0 font-medium" onClick={() => onAction(toast)}>
                {action}
              </Button>
            )}
            <IconButton size="compact" label="Dismiss" className="shrink-0" onClick={() => onDismiss(toast)}>
              <X aria-hidden="true" />
            </IconButton>
          </div>
        );
      })}
    </div>
  );
}
