"use strict";

// Darwin dev_t uses the high byte for the driver and the low 24 bits for the unit.
const major = device => device >>> 24;
const minor = device => device & 0xffffff;

function descriptors(fs) {
  return fs.readdirSync("/dev/fd").map(Number).filter(fd => Number.isInteger(fd) && fd > 2);
}

function snapshot(fs) {
  const before = new Map();
  for (const fd of descriptors(fs)) {
    try {
      const stat = fs.fstatSync(fd);
      if (stat.isCharacterDevice()) before.set(fd, stat.rdev);
    } catch (error) {
      // The directory listing can include its own already closed descriptor.
      if (error.code !== "EBADF") throw error;
    }
  }
  return before;
}

function close(fs, fd) {
  try { fs.closeSync(fd); } catch { /* Never retry a potentially reused number. */ }
}

function release(fs, before, terminal) {
  if (terminal && !Number.isInteger(terminal.fd)) return;
  const ptmx = fs.statSync("/dev/ptmx");
  if (!ptmx.isCharacterDevice()) return;
  const driver = major(ptmx.rdev);
  const masters = [], others = [];
  for (const fd of descriptors(fs)) {
    if (fd === terminal?.fd) continue;
    let stat;
    try { stat = fs.fstatSync(fd); } catch { continue; }
    // The exit thread leaves a kqueue open, but we cannot distinguish it safely from Node's own queues.
    if (!stat.isCharacterDevice()) continue;
    // A concurrent close can free the number for a different device during spawn.
    if (before.get(fd) === stat.rdev) continue;
    if (major(stat.rdev) === driver) masters.push({ fd, unit: minor(stat.rdev) });
    else others.push({ fd, device: stat.rdev });
  }

  // Only node-pty opens masters in these two Node processes, synchronously.
  // Its 1.1.0 Mac driver never hands the spare or parent slave to a stream.
  if (masters.length > (terminal ? 1 : 2)) return;
  const matches = others.filter(({ device }) => {
    try {
      if (terminal) return fs.statSync(terminal.ptsName).rdev === device;
      // A failed posix_spawn returns no terminal or slave name.
      const unit = minor(device);
      return masters.some(master => master.unit === unit) &&
        fs.statSync(`/dev/ttys${String(unit).padStart(3, "0")}`).rdev === device;
    } catch { return false; }
  });
  // Closing the master can revoke its slave name.
  for (const { fd } of masters) close(fs, fd);
  if (matches.length !== 1) return;
  const slave = matches[0].fd;
  if (!terminal) return close(fs, slave);

  // Keep the slave until the final output drains. Its name may already
  // be revoked then, but this is the only owner of the parent descriptor.
  let closed = false;
  terminal.onExit(() => {
    if (closed) return;
    closed = true;
    close(fs, slave);
  });
}

module.exports = function spawnMacPty(spawn, fs = require("node:fs")) {
  let before;
  try { before = snapshot(fs); } catch { return spawn(); }
  let terminal;
  try {
    terminal = spawn();
    return terminal;
  } finally {
    try { release(fs, before, terminal); } catch { /* Keep the original spawn result. */ }
  }
};
