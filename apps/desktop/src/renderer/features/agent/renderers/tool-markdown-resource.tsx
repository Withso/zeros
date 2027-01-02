import { useEffect, useMemo, useState, type ReactElement } from "react";
import { FileText } from "lucide-react";
import type { ContentBlock, TextResourceContents } from "@zeros/protocol/agent-events";
import { Button } from "@/renderer/shared/ui/primitives/button";
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/renderer/shared/ui/primitives/dialog";
import { LocalLinkHtml } from "../local-links/text";
import { renderMarkdown } from "../markdown";

export function embeddedMarkdownResource(block: ContentBlock): TextResourceContents | undefined {
  if (block.type !== "resource" || !block.resource || !("text" in block.resource)) return;
  const resource = block.resource;
  if (typeof resource.text === "string" && typeof resource.mimeType === "string" &&
      resource.mimeType.split(";", 1)[0].trim().toLowerCase() === "text/markdown") return resource;
}

export function ToolMarkdownResource({ label, text, active, trigger }: { label: string; text: string; active: boolean; /** Instead of its own button. */ trigger?: ReactElement }) {
  const [open, setOpen] = useState(false);
  const visible = open && active;
  useEffect(() => { if (!active) setOpen(false); }, [active]);
  const html = useMemo(() => visible ? renderMarkdown(text, { images: false }) : "", [text, visible]);
  return (
    <Dialog open={visible} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        {trigger ?? <Button type="button" variant="ghost" aria-label={`Preview ${label}`} disabled={!active}>
          <FileText aria-hidden="true" />
          <span className="max-w-60 truncate">{label}</span>
        </Button>}
      </DialogTrigger>
      <DialogContent size="lg" aria-describedby={undefined} className="flex max-h-dvh flex-col overflow-hidden" data-zeros-root="">
        <DialogHeader><DialogTitle>{label}</DialogTitle></DialogHeader>
        <DialogBody className="overflow-y-auto">
          {/* The payload is already in the transcript; previewing it has no filesystem or media request. */}
          <LocalLinkHtml className="zeros-agent-md zeros-agent-md--document select-text text-reading" html={html} links={false} />
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
