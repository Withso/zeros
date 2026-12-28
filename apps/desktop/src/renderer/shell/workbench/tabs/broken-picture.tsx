import { useEffect, useState } from "react";
import { Image } from "lucide-react";
import { workspaceLfsFileState } from "@/renderer/platform/files";
import { useDelayedPending } from "@/renderer/shared/lib/use-delayed-pending";
import { EmptyState } from "@/renderer/shared/ui/layout/empty-state";
import { ZerosSpinner } from "@/renderer/shared/ui/loading";
import { Button } from "@/renderer/shared/ui/primitives";

/** Stands in place of a picture that can't be shown. One that Git LFS keeps elsewhere is fetched first, and `reload` shows it. */
export function BrokenPicture({ cwd, path, reload }: { cwd?: string; path: string; reload?: () => Promise<unknown> }) {
  const [state, setState] = useState<"waiting" | "missing" | "failed" | "broken">("waiting");
  const [retries, setRetries] = useState(0);
  const slow = useDelayedPending(state === "waiting");
  useEffect(() => {
    let current = true;
    const ask = async () => {
      if (!cwd || !reload) return "broken";
      let answer = await workspaceLfsFileState(cwd, path, retries > 0);
      while (current && answer === "pending") answer = await workspaceLfsFileState(cwd, path, false);
      if (current && answer === "ready") await reload();
      return answer === "missing" || answer === "failed" ? answer : "broken";
    };
    void ask().catch(() => "broken" as const).then(answer => { if (current) setState(answer); });
    return () => { current = false; };
  // `reload` is new with every render and always reads the same file.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd, path, retries]);

  if (state === "waiting") return slow || retries > 0 ? <ZerosSpinner size={20} label="Loading" /> : null;
  if (state === "missing") return <EmptyState icon={Image}>Install Git LFS to see this image</EmptyState>;
  if (state === "failed") return (
    <EmptyState icon={Image} action={<Button onClick={() => { setState("waiting"); setRetries(count => count + 1); }}>Try again</Button>}>
      Couldn’t download this image
    </EmptyState>
  );
  return <EmptyState icon={Image}>This image can't be previewed. Download it to open it.</EmptyState>;
}
