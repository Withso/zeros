// Preloaded into the installed CLI by the Relay journey's rehearsal only: the
// sign-in service and the Dev preview answer on loopback. Nothing else changes.
const preview = process.env.ZEROS_JOURNEY_PREVIEW;
const real = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new globalThis.URL(input instanceof globalThis.Request ? input.url : input);
  if (url.origin === "https://api.workos.com") return real(`${preview}/workos${url.pathname}`, init);
  if (url.origin === "https://dev-api.zeros.build") return real(`${preview}/preview${url.pathname}`, init);
  return real(input, init);
};
