import { shellOpenUrl } from "@/renderer/platform/app";
import { CHANGELOG_URL } from "../../../../shared/changelog-url";

/** Opens the public changelog: the update toast's See changes and the profile menu's What's new. */
export function openChangelog(): void {
  void shellOpenUrl(CHANGELOG_URL).catch(() => {});
}
