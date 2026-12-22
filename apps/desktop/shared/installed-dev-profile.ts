declare const __ZEROS_INSTALLED_DEV_PROFILE__: boolean | undefined;

export function installedDevProfile(): boolean {
  return typeof __ZEROS_INSTALLED_DEV_PROFILE__ !== "undefined" &&
    __ZEROS_INSTALLED_DEV_PROFILE__ === true && process.platform === "darwin" &&
    !(process as NodeJS.Process & { defaultApp?: boolean }).defaultApp;
}

export function assertInstalledDevProfile(env: NodeJS.ProcessEnv = process.env): void {
  if (env.ZEROS_CHANNEL !== "dev" || env.ZEROS_DEV === "1" || env.ZEROS_RUNTIME_MODE === "dev" ||
      env.ZEROS_LOCAL_DEVELOPMENT === "1" || env.ZEROS_HOST_PROFILE || env.ZEROS_DATA_DIR ||
      env.ZEROS_STATE_ROOT || env.ZEROS_USER_SETTINGS_DIR || env.ZEROS_WORKSPACES_DIR ||
      env.ZEROS_DESIGN_WORKSPACES_DIR || (env.ZEROS_INSTANCE && !/^[a-z0-9][a-z0-9._-]{0,39}$/.test(env.ZEROS_INSTANCE)))
    throw new Error("The installed Dev engine requires its own Dev profile.");
}
