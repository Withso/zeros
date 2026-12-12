import { managedSettingsPath, readSettingsFile } from "./files";
import { resolveSettings } from "./resolve";
import { readSettingsSnapshot } from "./snapshot";

function isSettingsTable(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Only device and managed settings authorize a binary to receive a device credential. Runs in Electron's main
 * process, which reads the engine's published snapshot of This Mac settings instead of opening zeros.db.
 */
export function deviceProviderExecutable(provider: string): string | undefined {
  const user = readSettingsSnapshot();
  const managed = readSettingsFile(managedSettingsPath());
  if (user.error || managed.error) throw new Error("Couldn’t read the provider settings.");
  const { effective } = resolveSettings({ user: user.doc, managed: managed.doc });
  const providers = effective.providers;
  if (!isSettingsTable(providers) || !Object.hasOwn(providers, provider)) return;
  const config = providers[provider];
  if (!isSettingsTable(config)) return;
  const executable = config.executable_path;
  return typeof executable === "string" ? executable.trim() || undefined : undefined;
}
