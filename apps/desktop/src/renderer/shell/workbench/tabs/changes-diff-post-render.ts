import type { FileContents, FileDiffMetadata } from "@pierre/diffs";

export function changesDiffPostRenderTarget(
  instance: unknown,
): { path: string; file?: FileContents } | null {
  const rendered = instance as {
    type?: string;
    file?: FileContents;
    fileDiff?: FileDiffMetadata;
  };
  if (rendered.type === "file" && rendered.file)
    return { path: rendered.file.name, file: rendered.file };
  if (
    (rendered.type === "diff" || rendered.type === "file-diff") &&
    rendered.fileDiff
  )
    return { path: rendered.fileDiff.name };
  return null;
}
