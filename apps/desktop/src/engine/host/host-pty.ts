// The single-file Bun engine has no native PTY driver. Only a Node host
// opening an actual terminal or interactive sign-in needs one.
export const spawnPty: typeof import("node-pty").spawn = (...args) => {
  const pty: typeof import("node-pty") = require("node-pty");
  return pty.spawn(...args);
};
