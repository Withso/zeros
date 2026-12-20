import { shellOpenUrl } from "@/renderer/platform/app";

export const CHANGELOG_URL = "https://zeros.build/changelog";

/** Opens the public changelog: the update toast's See changes and Help's What's new. */
export function openChangelog(): void {
  void shellOpenUrl(CHANGELOG_URL).catch(() => {});
}
