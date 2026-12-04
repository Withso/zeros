import type { CodeViewItem, FileContents } from "@pierre/diffs";
import type { ReviewAnnotationPayload } from "@/renderer/features/code-review/review-annotations";
import { reviewContentRevision } from "@/renderer/features/code-review/review-anchors";
import { diffViewVersion } from "./diff-view-version";

export function resolvedConflictCodeViewItem<
  LAnnotation extends ReviewAnnotationPayload,
>({
  id,
  file,
  annotations,
  active,
  collapsed,
  accepting,
}: {
  id: string;
  file: FileContents;
  annotations: Extract<
    CodeViewItem<LAnnotation>,
    { type: "file" }
  >["annotations"];
  active: boolean;
  collapsed: boolean;
  accepting: boolean;
}): Extract<CodeViewItem<LAnnotation>, { type: "file" }> {
  return {
    id,
    type: "file",
    file,
    annotations,
    collapsed,
    version: diffViewVersion(
      `${reviewContentRevision(file.contents)}:${active}:${collapsed}:${accepting}`,
    ),
  };
}
