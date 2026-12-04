import { Fragment } from "react";
import { Zap } from "lucide-react";

export function ModelMetadata({ parts }: { parts: readonly string[] }) {
  return parts.map((part, index) => <Fragment key={part}>
    {index > 0 && " "}
    {part === "Fast" || part === "Ultrafast" ? <span className="text-fg2 inline-flex items-center align-middle">
      <span className="sr-only">{part}</span>
      <Zap aria-hidden="true" className="size-3" />
      {part === "Ultrafast" && <Zap aria-hidden="true" className="-ml-1 size-3" />}
    </span> : part}
  </Fragment>);
}
