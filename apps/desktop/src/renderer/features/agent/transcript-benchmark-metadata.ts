export const transcriptPaintBenchmarkEnabled =
  typeof window !== "undefined" && window.__ZEROS_TRANSCRIPT_PAINT_BENCHMARK__ === true;

export function transcriptBenchmarkRootMetadata(
  enabled: boolean,
  windowVersion: number | undefined,
  acceptedRevision: number | null,
) {
  if (!enabled) return {};
  return {
    "data-transcript-window-version": windowVersion === undefined ? undefined : String(windowVersion),
    "data-transcript-content-revision": acceptedRevision === null ? undefined : String(acceptedRevision),
  };
}
