import { managedSettingsPath, readSettingsFile, userSettingsPath } from "./files";
import { resolveSettings } from "./resolve";

function isSettingsTable(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A checkout may configure its own sessions, but may not select the binary that receives a device credential. */
export function deviceProviderExecutable(provider: string): string | undefined {
  const user = readSettingsFile(userSettingsPath());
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
