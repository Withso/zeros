import * as React from "react";
import { CircleAlert } from "lucide-react";

import { copyToClipboardWithFallback } from "../shared/lib/clipboard";
import { ErrorBoundary, type ErrorBoundaryFailure } from "../shared/ui/error-boundary";
import { EmptyState } from "../shared/ui/layout/empty-state";
import { Button } from "../shared/ui/primitives/button";

const COPIED_FEEDBACK_MS = 1500;

/** The workspace area's own crash boundary: a failure in one workspace's chat
 *  or workbench leaves the sidebar and other workspaces usable. The app root
 *  boundary stays the last resort. Switching workspace clears the error. */
export function WorkspaceErrorBoundary({
  workspaceKey,
  name,
  children,
}: {
  workspaceKey: string | null;
  name: string;
  children: React.ReactNode;
}) {
  return (
    <ErrorBoundary
      boundary="workspace"
      resetKey={workspaceKey}
      fallback={(failure) => <WorkspaceErrorPanel name={name} failure={failure} />}
    >
      {children}
    </ErrorBoundary>
  );
}

function failureDetails({ error, componentStack }: ErrorBoundaryFailure): string {
  const lines = [error?.stack || (error ? `${error.name}: ${error.message}` : "Unknown error")];
  if (componentStack) lines.push("", `Component stack:${componentStack}`);
  return lines.join("\n");
}

function WorkspaceErrorPanel({ name, failure }: { name: string; failure: ErrorBoundaryFailure }) {
  const [copied, setCopied] = React.useState(false);
  React.useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = async () => {
    if (await copyToClipboardWithFallback(failureDetails(failure))) setCopied(true);
  };
  return (
    <EmptyState
      icon={CircleAlert}
      title={`${name} couldn't be shown`}
      role="alert"
      data-workspace-error=""
      action={
        <div className="flex items-center gap-2">
          <Button onClick={failure.reset}>Retry</Button>
          <Button variant="ghost" onClick={() => { void copy(); }}>
            {copied ? "Copied" : "Copy details"}
          </Button>
        </div>
      }
    >
      Something went wrong in this workspace. Other workspaces still work.
    </EmptyState>
  );
}
