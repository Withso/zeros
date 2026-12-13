// Loaded with --require into a host process under test. It records every
// network attempt made through Node's net, dgram and dns modules, and refuses
// any that is not a Unix socket, so the test can show the host made none.
// Git and other children are not Node: the syscall trace covers them.
"use strict";
const fs = require("node:fs");
const net = require("node:net");
const dgram = require("node:dgram");
const dns = require("node:dns");

const log = process.env.ZEROS_TEST_NETWORK_LOG;
if (!log) throw new Error("ZEROS_TEST_NETWORK_LOG is not set");

function record(entry) {
  fs.appendFileSync(log, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
}

function unixPath(args) {
  const [first] = args;
  if (Array.isArray(first)) return unixPath(first);
  if (typeof first === "string" && !/^\d+$/.test(first)) return first;
  if (first && typeof first === "object" && typeof first.path === "string") return first.path;
  return null;
}

function describe(args) {
  const [first, second] = args;
  if (Array.isArray(first)) return describe(first);
  if (first && typeof first === "object") return { host: first.host ?? null, port: first.port ?? null };
  return { host: typeof second === "string" ? second : null, port: first ?? null };
}

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  const where = unixPath(args);
  if (where !== null) {
    record({ kind: "unix-connect", path: where });
    return connect.apply(this, args);
  }
  record({ kind: "inet-connect", ...describe(args) });
  throw new Error("Network access is refused in this test.");
};

const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function guardedListen(...args) {
  const where = unixPath(args);
  if (where !== null) {
    record({ kind: "unix-listen", path: where });
    return listen.apply(this, args);
  }
  record({ kind: "inet-listen", ...describe(args) });
  throw new Error("Listening on the network is refused in this test.");
};

dgram.createSocket = function guardedCreateSocket(...args) {
  record({ kind: "udp-socket", type: typeof args[0] === "string" ? args[0] : args[0]?.type ?? null });
  throw new Error("UDP is refused in this test.");
};

for (const name of ["lookup", "lookupService", "resolve", "resolve4", "resolve6", "resolveAny", "resolveSrv", "resolveTxt", "reverse"]) {
  const original = dns[name];
  if (typeof original !== "function") continue;
  dns[name] = function guardedDns(...args) {
    record({ kind: "dns", call: name, name: typeof args[0] === "string" ? args[0] : null });
    throw new Error("DNS is refused in this test.");
  };
  const promised = dns.promises[name];
  if (typeof promised === "function") {
    dns.promises[name] = async function guardedDnsPromise(...args) {
      record({ kind: "dns", call: name, name: typeof args[0] === "string" ? args[0] : null });
      throw new Error("DNS is refused in this test.");
    };
  }
}
