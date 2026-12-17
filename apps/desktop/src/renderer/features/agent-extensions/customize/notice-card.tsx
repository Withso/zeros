// A boxed notice with a title, one line and its action, for a state that
// changes what a whole view or drawer can do (Cust-MCP-Repo-view #5).

import type { HTMLAttributes, ReactNode } from "react";
import { CircleAlert, TriangleAlert } from "lucide-react";

import { cn } from "../../../shared/ui/cn";

export function NoticeCard({ tone, title, detail, action, className, ...props }: {
  tone: "warning" | "error";
  title: string;
  detail?: string;
  action?: ReactNode;
} & Omit<HTMLAttributes<HTMLDivElement>, "title">) {
  const Icon = tone === "error" ? CircleAlert : TriangleAlert;
  return (
    <div {...props} className={cn("bg-bg1-raised border-border1 flex min-w-0 items-center gap-2 rounded-lg border px-3 py-2.5", className)}>
      <Icon aria-hidden="true" className={cn("size-4 shrink-0", tone === "error" ? "text-red-text" : "text-yellow-text")} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span data-notice-title="" className="text-fg1 text-xs leading-4.5">{title}</span>
        {detail ? <span data-notice-detail="" className="text-fg3 text-3xxs leading-4">{detail}</span> : null}
      </span>
      {action ? <span className="flex shrink-0 items-center gap-1">{action}</span> : null}
    </div>
  );
}
