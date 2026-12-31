import { cn } from "../../shared/ui/cn";

/** Decorative: the tab names the state in its accessible label. */
export function ChatUnreadDot({ className, failed }: { className?: string; failed?: boolean }) {
  return (
    <span
      className={cn(
        "inline-flex size-3.5 shrink-0 items-center justify-center",
        className,
      )}
      aria-hidden="true"
      data-chat-unread=""
    >
      <span className={cn(failed ? "bg-red-text" : "bg-violet-text", "size-1.5 rounded-full")} />
    </span>
  );
}
