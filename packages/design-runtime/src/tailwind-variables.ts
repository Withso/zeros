export const MAX_TAILWIND_CANDIDATES = 4096;

/** Prepared linked stylesheets cache these alongside their CSS so every
 * frame need not scan the whole shared stylesheet during identity reads. */
export function designTailwindVariables(css: string): string[] {
  return [...new Set([...css.matchAll(/var\(\s*(--[A-Za-z0-9_-]+)/g)].map((match) => match[1]!))]
    .sort().slice(0, MAX_TAILWIND_CANDIDATES);
}
