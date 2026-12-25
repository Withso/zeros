// In place of the app while this Mac's data can't be opened. Behind it there would be an app that looks empty.
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { CircleArrowUp, HardDrive, TriangleAlert } from "lucide-react";
import { parseDataProblem, type DataProblem } from "../../../shared/data-problem";
import { shellOpenUrl } from "../platform/app";
import { isElectron, nativeInvoke, nativeListen } from "../platform/runtime";
import { useUpdater } from "../platform/updater";
import { copyToClipboardWithFallback } from "../shared/lib/clipboard";
import { EmptyState } from "../shared/ui/layout/empty-state";
import { Button } from "../shared/ui/primitives/button";
import { toast } from "../shared/ui/primitives/elements";

const DOWNLOAD_URL = "https://zeros.build/";

let current: DataProblem | null = null, watched = false;
const listeners = new Set<() => void>();
function take(value: unknown): void {
  current = parseDataProblem(value);
  for (const listener of [...listeners]) listener();
}
const ask = (retry = false) => nativeInvoke<unknown>("engine_data_problem", { retry }).then(take);
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!watched && isElectron()) {
    watched = true;
    void nativeListen("data-problem", take).then(() => ask()).catch(error => console.warn("[Zeros] could not ask about this Mac's data:", error));
  }
  return () => { listeners.delete(listener); };
}

const WORDS: Record<DataProblem["reason"], { icon: typeof HardDrive; title: string; text: string }> = {
  newer: { icon: CircleArrowUp, title: "Update Zeros to open your data", text: "A newer version of Zeros was used on this Mac. Your chats and workspaces are still here." },
  "no-space": { icon: HardDrive, title: "Free up some space to open Zeros", text: "This Mac's disk is full. Your chats and workspaces are still here." },
  other: { icon: TriangleAlert, title: "Zeros couldn't open your data", text: "Nothing was deleted. Try again, or send us the details." },
};

function Update() {
  const { status, checkNow, install } = useUpdater(), [checked, setChecked] = useState(false), [pressed, setPressed] = useState(false);
  useEffect(() => { void checkNow().finally(() => setChecked(true)); }, [checkNow]);
  const ready = status.kind === "ready", coming = status.kind === "checking" || status.kind === "available" || status.kind === "downloading";
  useEffect(() => { if (pressed && ready) void install({ requireReady: true }); }, [pressed, ready, install]);
  if (checked && !ready && !coming) return <Button variant="primary" onClick={() => void shellOpenUrl(DOWNLOAD_URL).catch(() => {})}>Download Zeros</Button>;
  return <Button variant="primary" loading={!checked || pressed} onClick={() => setPressed(true)}>Update Zeros</Button>;
}

function TryAgain() {
  const [trying, setTrying] = useState(false);
  return <Button variant="primary" loading={trying} onClick={() => { setTrying(true); void ask(true).catch(() => {}).finally(() => setTrying(false)); }}>Try again</Button>;
}

async function copyDetails({ reason, detail }: DataProblem): Promise<void> {
  const info = await nativeInvoke<{ version?: string; platform?: string; arch?: string }>("app_info").catch(() => null);
  const text = [`Zeros ${[info?.version, info?.platform, info?.arch].filter(Boolean).join(" ")}`.trim(), `The data can't be opened (${reason})`, detail].join("\n");
  if (await copyToClipboardWithFallback(text)) toast.success("Copied");
  else toast.error("Couldn't copy the details");
}

function DataUnavailable({ problem }: { problem: DataProblem }) {
  const { icon, title, text } = WORDS[problem.reason];
  return (
    <div className="bg-bg1 fixed inset-0 flex flex-col" data-data-unavailable={problem.reason}>
      {/* The title bar is hidden; this band is the only way to move the window. */}
      <div className="h-10 shrink-0" data-tauri-drag-region aria-hidden="true" />
      <EmptyState icon={icon} title={title} role="alert"
        action={problem.reason === "newer" ? <Update /> : (
          <div className="flex items-center gap-2">
            <TryAgain />
            {problem.reason === "other" && <Button variant="secondary" onClick={() => void copyDetails(problem)}>Copy details</Button>}
          </div>
        )}>{text}</EmptyState>
    </div>
  );
}

export function DataGate({ children }: { children: ReactNode }) {
  const problem = useSyncExternalStore(subscribe, () => current, () => null);
  return problem ? <DataUnavailable problem={problem} /> : <>{children}</>;
}
