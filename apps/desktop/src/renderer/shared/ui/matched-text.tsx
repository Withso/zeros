const NO_MATCH: ReadonlySet<number> = new Set();

/** Picker text with its matched letters semibold fg1, shared by the @ and /
 * menus and the command palette. `text` starts at index `from` of the string
 * `matches` indexes, so one set can cover a name and its folder hint. */
export function MatchedText({
  text,
  from = 0,
  matches = NO_MATCH,
}: {
  text: string;
  from?: number;
  matches?: ReadonlySet<number>;
}) {
  if (matches.size === 0) return text;
  const runs: { text: string; matched: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const matched = matches.has(from + i);
    const last = runs[runs.length - 1];
    if (last && last.matched === matched) last.text += text[i];
    else runs.push({ text: text[i]!, matched });
  }
  return runs.map((run, i) =>
    run.matched ? (
      <span key={i} data-match className="text-fg1 font-semibold">
        {run.text}
      </span>
    ) : (
      run.text
    ),
  );
}
