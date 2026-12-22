// Preloaded into the installed CLI by the Relay journey's rehearsal only: the
// sign-in service and the Dev preview answer on loopback. Nothing else changes.
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";

// Several rehearsed machines are this one: each says its own name.
if (process.env.ZEROS_JOURNEY_HOSTNAME) {
  os.hostname = () => process.env.ZEROS_JOURNEY_HOSTNAME;
  syncBuiltinESMExports();
}
const real = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new globalThis.URL(input instanceof globalThis.Request ? input.url : input);
  if (url.origin === "https://api.workos.com") return real(`${process.env.ZEROS_JOURNEY_PREVIEW}/workos${url.pathname}`, init);
  if (url.origin === "https://dev-api.zeros.build") return real(`${process.env.ZEROS_JOURNEY_PREVIEW}/preview${url.pathname}`, init);
  return real(input, init);
};
