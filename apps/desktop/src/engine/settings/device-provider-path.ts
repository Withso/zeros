import { managedSettingsPath, readSettingsFile, userSettingsPath } from "./files";
import { resolveSettings } from "./resolve";

/** Native account actions have no workspace authority. Only device and managed
 * settings may select the executable which receives the selected credential. */
export function deviceProviderExecutable(provider: string): string | undefined {
  const user = readSettingsFile(userSettingsPath());
  const managed = readSettingsFile(managedSettingsPath());
  if (user.error || managed.error) throw new Error("Couldn’t read the provider settings.");
  const { effective } = resolveSettings({ user: user.doc, managed: managed.doc });
  const providers = effective.providers;
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) return;
  const config = providers[provider];
  if (!config || typeof config !== "object" || Array.isArray(config)) return;
  const path = config.executable_path;
  return typeof path === "string" && path.trim() ? path.trim() : undefined;
}
