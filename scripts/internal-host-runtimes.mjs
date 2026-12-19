/**
 * The file names of the provider runtimes an internal host build may ship
 * beside its launcher. The build writes them and the host looks for them
 * under these names, so the two can't drift; Windows needs the `.exe` the
 * host's trust check expects.
 */
export function internalHostRuntimeFile(name, platform = process.platform) {
  if (name !== "claude" && name !== "codex") throw new Error("Unknown internal host runtime");
  return platform === "win32" ? `${name}.exe` : name;
}
