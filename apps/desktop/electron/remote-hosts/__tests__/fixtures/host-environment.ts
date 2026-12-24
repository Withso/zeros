/** What a host that keeps closed spaces takes from the person who starts it: their systemd session is in the last two. */
export const hostEnvironment = (): Record<string, string> =>
  Object.fromEntries(["PATH", "USER", "LOGNAME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"].flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]!]]));
