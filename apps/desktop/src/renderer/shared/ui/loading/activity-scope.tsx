import { createContext, useContext, useEffect, useState, type RefObject } from "react";
import { documentIsForeground, observeElementActivity } from "@/renderer/shared/lib/element-activity";

/** Whether the surface that owns these moving parts shows, wherever its
 * workspace runs. Display only: nothing that keeps a chat or a row up to date
 * may read it. Undefined, without such an owner, keeps the parts' own
 * scheduling; the shared primitives never infer an owner. */
export const ActivityScope = createContext<boolean | undefined>(undefined);

export function useElementActivity(ref: RefObject<Element>, enabled = true): boolean {
  const scope = useContext(ActivityScope);
  // What appears while Zeros isn't in front is at rest from its first paint.
  const [active, setActive] = useState(documentIsForeground);
  useEffect(() => {
    if (scope !== true || !enabled || !ref.current) return;
    return observeElementActivity(ref.current, setActive);
  }, [scope, enabled, ref]);
  return scope === undefined || (scope && active);
}
