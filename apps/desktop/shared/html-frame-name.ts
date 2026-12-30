/** What a closed-off frame shows: an HTML file (Files), or an HTML artifact of a chat. */
export type HtmlFrameKind = "file" | "card";

/** The name of a closed-off frame. Main reads in it what the frame shows, before the frame loads anything. */
export const htmlFrameName = (kind: HtmlFrameKind, id: string): string => `zeros-html-${kind}-${id.replace(/[^A-Za-z0-9]/g, "")}`;

export function htmlFrameKind(name: unknown): HtmlFrameKind | null {
  const kind = typeof name === "string" ? /^zeros-html-(file|card)-[A-Za-z0-9]{1,64}$/.exec(name)?.[1] : undefined;
  return (kind as HtmlFrameKind | undefined) ?? null;
}
