// Preloaded (`node --import`) into the control plane the load harness starts.
// The process may reach only loopback and the target database host: Boat,
// GitHub and WorkOS calls go to the harness's local fakes, Boat's protected
// worker routes go to the harness's TLS route proxy, and any other outbound
// connection fails before a byte leaves the machine.
import net from "node:net";
import tls from "node:tls";

const harness = process.env.LOAD_HARNESS_URL;
const routePort = Number(process.env.LOAD_ROUTE_PORT);
if (!harness || !/^http:\/\/127\.0\.0\.1:\d+$/.test(harness) || !Number.isInteger(routePort))
  throw new Error("load egress guard: harness address missing");
const allowed = new Set(["127.0.0.1", "::1", "localhost",
  ...(process.env.LOAD_ALLOWED_HOSTS ?? "").split(",").map(host => host.trim().toLowerCase()).filter(Boolean)]);
const FAKES = [
  ["boat.dev", "/boat"], ["api.github.com", "/github"], ["api.workos.com", "/workos"],
  // The WorkOS SDK uses the auth issuer's host as its API host (a custom auth domain).
  ["identity.example.test", "/workos"],
];
const ROUTE_HOST = /^[a-z0-9-]+-\d+\.on\.boat\.dev$/;

const nativeFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const request = new globalThis.Request(input, init);
  const url = new URL(request.url);
  const fake = FAKES.find(([host]) => url.hostname === host);
  if (fake) return nativeFetch(new globalThis.Request(`${harness}${fake[1]}${url.pathname}${url.search}`, request));
  return nativeFetch(request);
};

// A protected worker route (wss://…on.boat.dev) becomes a plain connection to
// the harness's route proxy, which routes by the Host header to the simulated
// worker's own listener. No TLS: the simulated VM has no certificate.
const nativeTls = tls.connect;
tls.connect = function (...args) {
  const options = args.find(value => value && typeof value === "object" && !Array.isArray(value));
  const host = String(options?.servername ?? options?.host ?? "").toLowerCase();
  if (options && ROUTE_HOST.test(host)) {
    const callback = args.find(value => typeof value === "function");
    const socket = net.connect({ host: "127.0.0.1", port: routePort });
    if (callback) socket.once("connect", callback);
    return socket;
  }
  return nativeTls.apply(this, args);
};

const nativeConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = args[0];
  const options = Array.isArray(first) ? first[0] : first;
  const host = typeof options === "object" && options !== null ? options.host ?? (options.path ? "localhost" : "localhost")
    : typeof args[1] === "string" ? args[1] : "localhost";
  if (!allowed.has(String(host).toLowerCase())) {
    process.emitWarning(`load egress guard refused an outbound connection to ${String(host).replace(/[^a-z0-9.:-]/gi, "?").slice(0, 80)}`);
    queueMicrotask(() => this.destroy(Object.assign(new Error("load harness: outbound network refused"), { code: "ECONNREFUSED" })));
    return this;
  }
  return nativeConnect.apply(this, args);
};
