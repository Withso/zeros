/**
 * What the dev attach entry point tells the SSH carrier, outside the byte
 * stream it relays. It is the forced command of a controller's restricted SSH
 * key, so its exit status arrives as the ssh client's own exit status, and a
 * line it writes to standard error arrives on the client's standard error.
 * Nothing else here: the relayed bytes are never parsed on either side.
 */

/** The attach helper's exit codes: `zeros host`'s own (`HOST_CLI_EXIT`). */
export const HOST_ATTACH_EXIT = Object.freeze({ ok: 0, failed: 1, usage: 2, notRunning: 3 });

/** Written once on standard error when the profile's host is not running, with exit code 3. */
export const HOST_ATTACH_NOT_RUNNING_LINE = "zeros-attach: host not running";

/** Every line the helper writes on standard error starts with this. */
export const HOST_ATTACH_STDERR_PREFIX = "zeros-attach: ";
