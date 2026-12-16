import { Copy } from "lucide-react";
import { Button } from "../../shared/ui";
import { CodeTextarea } from "../../shared/ui/primitives";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../shared/ui/primitives/dialog";
import { MessageRow } from "../../shared/ui/primitives/message-row";
import { toast } from "../../shared/ui/primitives/elements";
import { copyToClipboardWithFallback } from "../../shared/lib/clipboard";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { getCloudV2BuildLog, type CloudV2Build } from "../../platform/cloud-v2";
import { BUILD_ICON } from "./build-history";
import { relativeAge } from "./cloud-computer-model";

/** A finished build's log does not change, so a read is kept per account, organization and build. */
const buildLogs = new KeyedAsyncCache<string>({ maxEntries: 8 });
export const buildLogKey = (ownerKey: string, buildId: string) => JSON.stringify([ownerKey, buildId]);

/** Whether a build has finished, so its log is complete and worth opening. */
export const buildHasLog = (build: Pick<CloudV2Build, "state">) =>
  build.state === "succeeded" || build.state === "failed" || build.state === "cancelled";

/** A build's saved log, read-only, with Copy log. Open while `build` is set. */
export function BuildLogDialog({ ownerKey, organizationId, build, onClose }: {
  /** The Cloud Computer's account and organization key (computerKey). */
  ownerKey: string; organizationId: string; build: CloudV2Build | null; onClose(): void;
}) {
  const read = useRecoveringRead(buildLogs, build ? buildLogKey(ownerKey, build.id) : null,
    () => getCloudV2BuildLog(organizationId, build!.id), { enabled: !!build, maxAgeMs: Infinity });
  const log = read.data;
  const age = build ? relativeAge(build.finishedAt ?? build.createdAt, Date.now()) : null;
  const copy = async () => {
    if (log === undefined) return;
    if (await copyToClipboardWithFallback(log)) toast.success("Log copied");
    else toast.error("Couldn't copy the log");
  };
  return (
    <Dialog open={build !== null} onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>{build ? `Build #${build.version} log` : "Build log"}</DialogTitle>
          <DialogDescription>{build ? [BUILD_ICON[build.state].label, age].filter(Boolean).join(" ") : null}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          {log !== undefined
            ? log ? <CodeTextarea aria-label={build ? `Build #${build.version} log` : "Build log"} value={log} readOnly />
              : <p className="text-fg2 m-0 text-xs">This build saved no output.</p>
            : read.error
              ? <MessageRow tone="error" role="alert" flush>The log could not be loaded.</MessageRow>
              : <div role="status" aria-busy="true" className="border-border1 h-80 rounded-sm border"><span className="sr-only">Loading log</span></div>}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" disabled={!log} onClick={() => void copy()}><Copy aria-hidden />Copy log</Button>
          <Button variant="secondary" onClick={onClose}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
