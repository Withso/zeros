import { useRef, useState } from "react";
import { Button } from "@/renderer/shared/ui/primitives/button";

/** The last turn ended because the conversation no longer fits the model's
 *  context. One card closes the turn: what happened on the left, the recovery
 *  on the right. Providers with compaction compact and then retry the turn;
 *  others (Cursor in cloud) offer Retry alone. */
export function ContextFullCard({
  onCompactAndRetry,
  onRetry,
}: {
  onCompactAndRetry?: () => Promise<void>;
  onRetry?: () => Promise<void>;
}) {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const action = onCompactAndRetry ?? onRetry;
  if (!action) return null;
  const run = async () => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not retry. Try again.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return (
    <section
      data-context-full-card=""
      aria-label="Context full"
      className="border-border2 bg-bg1-raised mt-2 min-w-0 rounded-lg border py-1.5 pr-1.5 pl-3 text-xs"
    >
      <div className="flex min-w-0 items-center justify-between gap-3">
        <span className="text-fg2 min-w-0">This chat is too long for the model&apos;s context.</span>
        <Button type="button" variant="secondary" loading={busy} onClick={() => void run()} className="shrink-0">
          {onCompactAndRetry ? "Compact & retry" : "Retry"}
        </Button>
      </div>
      {error && (
        <div role="alert" className="text-fg2 mt-1 pr-1.5">
          {error}
        </div>
      )}
    </section>
  );
}
