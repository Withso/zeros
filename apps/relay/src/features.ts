// The optional behaviours a peer may ask for in `X-Relay-Features`. Older peers parse room messages
// strictly, so a room adds a field or close code only for a peer that named the feature.

/** Each feature and the paths it may be asked on. `recovery` belongs to the host alone. */
const allowed = {
  "split-rates": ["/host", "/stream"],
  slow: ["/host", "/stream"],
  recovery: ["/host"],
  "many-passes": ["/host"],
  many: ["/host", "/stream"],
} as const satisfies Record<string, readonly string[]>;
export type Feature = keyof typeof allowed;

/** Longer headers, or more tokens, are ignored whole rather than read in part. */
const maxLength = 128;
const maxTokens = 8;

/**
 * The features a caller asked for that this path honours, in a fixed order. Tokens are separated by
 * commas, compared without case or surrounding space; unknown and repeated ones are ignored.
 */
export function features(header: string | null, path: string): Feature[] {
  if (!header || header.length > maxLength) return [];
  const tokens = header.split(",");
  if (tokens.length > maxTokens) return [];
  const asked = new Set(tokens.map((token) => token.trim().toLowerCase()));
  return (Object.keys(allowed) as Feature[]).filter(
    (name) => asked.has(name) && (allowed[name] as readonly string[]).includes(path),
  );
}
