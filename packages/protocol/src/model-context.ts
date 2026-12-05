// Claude's SDK model registry informs this shared engine and attachment fallback. Keep redundant [1m] catalog IDs for native-1M models because persisted chats reference them.

/** Use Claude's conservative 200K family floor for an unknown model. */
export const CLAUDE_DEFAULT_CONTEXT_WINDOW = 200_000;

const ONE_MILLION = 1_000_000;

/** Match native 1M models by base ID so dated and suffixed snapshots also match. */
const CLAUDE_NATIVE_1M =
  /claude-(?:fable-5|mythos-5|opus-5|opus-4-[78]|sonnet-5)/i;

/** Both [1m] and -1m are supported request suffixes. */
const CLAUDE_1M_SUFFIX = /(?:\[1m\]|-1m)\s*$/i;

/** Haiku advertises a suffix without usable 1M context; match it before the suffix rule. */
const CLAUDE_HAIKU = /claude-haiku/i;

/** Pre-runtime fallback in tokens; a measured runtime window takes precedence. */
export function claudeContextWindow(modelId: string | null | undefined): number {
  if (!modelId) return CLAUDE_DEFAULT_CONTEXT_WINDOW;
  const id = modelId.trim();
  if (CLAUDE_HAIKU.test(id)) return CLAUDE_DEFAULT_CONTEXT_WINDOW;
  if (CLAUDE_NATIVE_1M.test(id)) return ONE_MILLION;
  // Older Opus 4.5, 4.1 and 4.0 advertise the suffix without a 1M beta, but unlike Haiku still fall through to this estimate.
  if (CLAUDE_1M_SUFFIX.test(id)) return ONE_MILLION;
  return CLAUDE_DEFAULT_CONTEXT_WINDOW;
}

/** Context sizes Cursor's catalog has confirmed for a curated model's default
 *  variant. Cursor's SDK reports no window, so an unlisted model shows its
 *  used tokens without a percentage rather than a guessed fill. */
const CURSOR_DEFAULT_CONTEXT_WINDOWS: Readonly<Record<string, number>> = {
  "grok-4.7": 256_000,
};

const CURSOR_CONTEXT_PARAMETER = /^(?:context|context[-_]?(?:size|window|length)|max[-_]?context)$/i;

/** Tokens in a context label such as "256k", "500K", "1M" or "200000". */
export function parseContextSize(value: string | null | undefined): number | undefined {
  // Bounded and whitespace-free before matching: the label is provider data,
  // and adjacent optional `\s*` runs backtrack polynomially.
  const text = value?.trim() ?? "";
  if (!text || text.length > 32) return undefined;
  const match = text.replace(/\s+/g, "").match(/^(\d+(?:\.\d+)?)([km])?(?:tokens)?$/i);
  if (!match) return undefined;
  const scale = match[2]?.toLowerCase() === "m" ? 1_000_000 : match[2] ? 1_000 : 1;
  const tokens = Math.round(Number(match[1]) * scale);
  return Number.isSafeInteger(tokens) && tokens >= 1_000 ? tokens : undefined;
}

export function isCursorContextParameter(id: string): boolean {
  return CURSOR_CONTEXT_PARAMETER.test(id);
}

/** The window of a Cursor model selection: its explicit context parameter,
 *  else the curated default; undefined when Cursor has not confirmed one. */
export function cursorContextWindow(
  selection: { id: string; params?: ReadonlyArray<{ id: string; value: string }> } | null | undefined,
): number | undefined {
  if (!selection?.id) return undefined;
  for (const parameter of selection.params ?? []) {
    if (!isCursorContextParameter(parameter.id)) continue;
    const tokens = parseContextSize(parameter.value);
    if (tokens) return tokens;
  }
  return CURSOR_DEFAULT_CONTEXT_WINDOWS[selection.id.trim().toLowerCase()];
}

export interface ContextSizeOption {
  /** The provider's wire value for its context parameter. */
  value: string;
  /** Short size label, e.g. "256K". */
  label: string;
}

export interface ModelContextOptions {
  parameterId: string;
  options: ContextSizeOption[];
  /** The value the model's default variant uses, when it names one. */
  defaultValue?: string;
}

function contextLabel(value: string, label?: string): string {
  const tokens = parseContextSize(value) ?? parseContextSize(label);
  if (tokens) return tokens >= 1_000_000 ? `${+(tokens / 1_000_000).toFixed(1)}M` : `${Math.round(tokens / 1_000)}K`;
  return label?.trim() || value;
}

/** The context sizes a model's advertised parameters offer. Null unless the
 *  model offers more than one, so a single-size model shows no choice. */
export function modelContextOptions(model: {
  parameters?: ReadonlyArray<{ id: string; values: ReadonlyArray<{ value: string; label?: string }> }>;
  variants?: ReadonlyArray<{ parameters: ReadonlyArray<{ id: string; value: string }>; isDefault?: boolean }>;
} | null | undefined): ModelContextOptions | null {
  const parameter = model?.parameters?.find((candidate) => isCursorContextParameter(candidate.id));
  if (!parameter) return null;
  const seen = new Set<string>();
  const options = parameter.values.flatMap((entry) => {
    if (typeof entry.value !== "string" || !entry.value.trim() || seen.has(entry.value)) return [];
    seen.add(entry.value);
    return [{ value: entry.value, label: contextLabel(entry.value, entry.label) }];
  }).slice(0, 8);
  if (options.length < 2) return null;
  const defaultValue = model?.variants?.find((variant) => variant.isDefault)
    ?.parameters.find((entry) => entry.id === parameter.id)?.value;
  return {
    parameterId: parameter.id,
    options,
    ...(defaultValue && seen.has(defaultValue) ? { defaultValue } : {}),
  };
}
