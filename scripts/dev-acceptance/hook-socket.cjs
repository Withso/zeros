"use strict";

const fs = require("node:fs");
const net = require("node:net");

/** Listen on a copy's hook socket. A copy that was killed leaves its socket
 * file behind, so replace the file only when nothing answers on it; a copy
 * still running keeps its socket and this listen fails as before. */
function listenOnSocket(server, socketPath) {
  return new Promise((resolve, reject) => {
    const attempt = replaceStale => {
      const listening = () => {
        server.off("error", failed);
        resolve();
      };
      const failed = error => {
        server.off("listening", listening);
        if (error.code !== "EADDRINUSE" || !replaceStale) {
          reject(error);
          return;
        }
        const probe = net.connect(socketPath);
        probe.once("connect", () => {
          probe.destroy();
          reject(error);
        });
        probe.once("error", () => {
          fs.rmSync(socketPath, { force: true });
          attempt(false);
        });
      };
      server.once("listening", listening);
      server.once("error", failed);
      server.listen(socketPath);
    };
    attempt(true);
  });
}

module.exports = { listenOnSocket };
