export function internalHostRuntimeFile(name: "claude" | "codex", platform?: NodeJS.Platform): string;
export function internalHostCursorFiles(platform?: NodeJS.Platform): {
  script: "cursor-host.cjs"; sdkEntry: "cursor.cjs"; ripgrep: string; sandbox: string;
};
