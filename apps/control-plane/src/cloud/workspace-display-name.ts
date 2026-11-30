// Mirrors packages/protocol/src/workspace-display-name.ts for the standalone image.
export const WORKSPACE_NAME_LIMIT = 200;
export const WORKSPACE_TITLE_CODE_POINTS_FEATURE = "workspace-title-code-points";
export const UNSUPPORTED_WORKSPACE_NAME = "Names can't contain line breaks or invisible characters.";
const invalidLength = `A workspace name is 1 to ${WORKSPACE_NAME_LIMIT} characters.`;

// Joiners, shaping and direction marks, variation selectors and emoji tags can be part of visible names.
const unsupported = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u00ad\u200b\u202a-\u202e\u2060-\u206f\ufeff]/u;
const invisibleOnly = /^[\p{Default_Ignorable_Code_Point}\p{White_Space}\u2800]+$/u;

export function hasUnsupportedWorkspaceNameCharacters(name: string): boolean {
  return unsupported.test(name);
}

export function parseWorkspaceDisplayName(raw: string): { title: string } | { error: string } {
  const normalized = raw.normalize("NFC");
  const title = normalized.trim();
  if (hasUnsupportedWorkspaceNameCharacters(normalized) || invisibleOnly.test(normalized)) {
    return { error: UNSUPPORTED_WORKSPACE_NAME };
  }
  if (!title || Array.from(title).length > WORKSPACE_NAME_LIMIT) return { error: invalidLength };
  return { title };
}
