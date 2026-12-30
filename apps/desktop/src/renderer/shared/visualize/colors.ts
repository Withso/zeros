/** The app colours a drawing is made with. */
export const visualColors = [
  "bg1", "bg1-raised", "bg2", "bg2-hover", "border1", "border3", "fg1", "fg2", "fg3",
  "accent", "accent-text", "accent-bg", "green-text", "violet-text", "orange-text", "red-text", "yellow-text",
] as const;

export function liveColors(root: CSSStyleDeclaration): Record<string, string> {
  return Object.fromEntries(visualColors.map(name => [name, root.getPropertyValue("--" + name)]));
}
