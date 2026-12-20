// Sizing and naming for an agent's page in the Browser deck. The deck itself
// (browser-float-stack.tsx) rehosts the exact shared WebContentsView; it is
// never a second browser, screenshot replay, or provider-owned window.

const PIP_EDGE_GUTTER = 16;
const PIP_VIEWPORT_FRACTION = 0.52;
const PIP_MAX_WIDTH = 380;
const PIP_MAX_HEIGHT = 300;
const PIP_MIN_WIDTH = 280;
const PIP_MIN_HEIGHT = 176;

/** Fit the last full Browser viewport into the available workspace. This keeps
 * a desktop page legible and lets page/column geometry produce the naturally
 * varying preview sizes used by the native Browser surface. */
export function browserPictureInPictureSize(input: {
  availableWidth: number;
  availableHeight: number;
  sourceViewport?: { width: number; height: number };
}): { width: number; height: number } {
  const widthBudget = Math.max(1, input.availableWidth - 2 * PIP_EDGE_GUTTER);
  const heightBudget = Math.max(1, input.availableHeight - 2 * PIP_EDGE_GUTTER);
  const maximumWidth = Math.max(
    1,
    Math.min(
      PIP_MAX_WIDTH,
      widthBudget < PIP_MIN_WIDTH
        ? widthBudget
        : Math.max(
            PIP_MIN_WIDTH,
            Math.floor(widthBudget * PIP_VIEWPORT_FRACTION),
          ),
    ),
  );
  const maximumHeight = Math.max(
    1,
    Math.min(
      PIP_MAX_HEIGHT,
      heightBudget < PIP_MIN_HEIGHT
        ? heightBudget
        : Math.max(
            PIP_MIN_HEIGHT,
            Math.floor(heightBudget * PIP_VIEWPORT_FRACTION),
          ),
    ),
  );
  const source = input.sourceViewport;
  const ratio =
    source && source.width > 0 && source.height > 0
      ? source.width / source.height
      : 1_440 / 1_000;
  let width = maximumWidth;
  let height = Math.round(width / ratio);
  if (height > maximumHeight) {
    height = maximumHeight;
    width = Math.round(height * ratio);
  }
  return {
    width: Math.max(Math.min(PIP_MIN_WIDTH, maximumWidth), width),
    height: Math.max(Math.min(PIP_MIN_HEIGHT, maximumHeight), height),
  };
}

export function browserPictureInPictureTitle(
  title: string | undefined,
  url: string | undefined,
): string {
  return (
    browserHostname(url)?.replace(/^www\./, "") || title?.trim() || "Browser"
  );
}

export function browserPictureInPictureShouldResetHidden(input: {
  previousAgentActive: boolean;
  currentAgentActive: boolean;
  previousSessionId: string | undefined;
  currentSessionId: string | undefined;
}): boolean {
  return (
    input.currentAgentActive &&
    (!input.previousAgentActive ||
      (Boolean(input.currentSessionId) &&
        input.previousSessionId !== input.currentSessionId))
  );
}

function browserHostname(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).hostname || null;
  } catch {
    return null;
  }
}
