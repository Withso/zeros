export { sanitizeDesignDirectoryName, DESIGN_DIRECTORY_ID_PATTERN } from "@zeros/protocol/design-path";

export function hasInvalidDesignSettings(warnings: readonly string[]): boolean {
  // Tracked personal files are excluded entirely: they never supply authority.
  return warnings.some(
    (warning) =>
      !warning.includes("is tracked by Git") &&
      /design\.(directory|directory_id):|design:|file is malformed/.test(
        warning,
      ),
  );
}
