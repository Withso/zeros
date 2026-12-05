import { useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

export type SettingsAction = () => void | Promise<void>;

/** The Settings controller performs the operation. Only the initiating form may
 * acknowledge completion, even if the user dismisses and reopens it mid-save. */
export function useProviderSettingsAction() {
  const active = useRef(false);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useLayoutEffect(
    () => () => {
      active.current = false;
    },
    [],
  );

  async function run(
    id: string,
    action: SettingsAction,
    failure: string,
    onSuccess?: () => void,
  ) {
    if (active.current) return;
    active.current = true;
    setPending(id);
    setError(null);
    try {
      await action();
      if (active.current) onSuccess?.();
    } catch {
      // A provider error can include its request (including an API key).
      if (active.current) setError(failure);
    } finally {
      if (active.current) {
        active.current = false;
        setPending(null);
      }
    }
  }

  return { pending, error, run, clearError: () => setError(null) };
}

export function ProviderSettingsError({ children }: { children?: ReactNode }) {
  return children ? (
    <p role="alert" className="text-red-text m-0 text-xs">
      {children}
    </p>
  ) : null;
}
