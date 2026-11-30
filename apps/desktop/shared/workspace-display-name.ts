export const WORKSPACE_NAME_LIMIT = 120;
export const UNSUPPORTED_WORKSPACE_NAME = "Names can't contain line breaks or invisible characters.";

// Joiners, variation selectors and emoji tags are part of rendered text.
const unsupported = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u;

export function hasUnsupportedWorkspaceNameCharacters(name: string): boolean {
  return unsupported.test(name);
}
