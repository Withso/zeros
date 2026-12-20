"use strict";

const fs = require("node:fs");
const net = require("node:net");

function listen(server, socketPath) {
  return new Promise((resolve, reject) => {
    const listening = () => {
      server.off("error", failed);
      resolve();
    };
    const failed = error => {
      server.off("listening", listening);
      reject(error);
    };
    server.once("listening", listening);
    server.once("error", failed);
    server.listen(socketPath);
  });
}

/** Whether a listener accepts on the socket. Only a refusal or a missing file
 * counts as no; any other probe failure is treated as a live owner. */
function answers(socketPath) {
  return new Promise(resolve => {
    const probe = net.connect(socketPath);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", error => resolve(!["ECONNREFUSED", "ENOENT"].includes(error.code)));
  });
}

/**
 * Listen on a copy's hook socket and return a release for its slot lock.
 * A refused connection does not prove the socket's owner exited (a live
 * listener with a full backlog refuses too), so the slot is owned through an
 * exclusive lock that records the owner's process identity. A leftover
 * socket is replaced only after that lock proved its previous owner gone;
 * a live, unknown or unrecorded owner keeps its socket and the launch fails.
 */
async function listenOnSocket(server, socketPath) {
  const { acquireExclusiveLock, ownerAlive } = await import("../exclusive-file-lock.mjs");
  let ownerExited = false;
  const release = acquireExclusiveLock({
    file: `${socketPath}.lock`,
    classify: ({ owner }) => {
      if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0) throw new Error("Invalid Dev acceptance hook lock");
      if (ownerAlive(owner)) return "live";
      ownerExited = true;
      return "stale";
    },
    busyMessage: "This Dev acceptance copy is already running",
  });
  try {
    try {
      await listen(server, socketPath);
    } catch (error) {
      if (error.code !== "EADDRINUSE" || !ownerExited || await answers(socketPath)) throw error;
      fs.rmSync(socketPath, { force: true });
      await listen(server, socketPath);
    }
  } catch (error) {
    // After recovering a dead owner's record, keep this launch's own record:
    // the hook exits on failure, so the next launch can still prove the
    // leftover socket's owner gone. Otherwise restore the slot as found.
    if (!ownerExited) release();
    throw error;
  }
  return release;
}

module.exports = { listenOnSocket };
