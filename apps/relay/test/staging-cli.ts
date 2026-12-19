import { setTimeout as delay } from "node:timers/promises";
import { runStage, withAccountStage } from "./staging-deploy";
const [mode, ...extra] = process.argv.slice(2);
const failed = () => {
  console.error(
    "Relay staging did not complete. Verify dedicated access and the staging Worker state.",
  );
  process.exitCode = 1;
};
if (mode === "--account" && !extra.length) {
  // Public keys only: a Dev preview's GET /v1/remote-hosts/relay/issuer.
  const issuer = {
    request: process.env.RELAY_STAGING_ISSUER_REQUEST_KEY ?? "",
    ticket: process.env.RELAY_STAGING_ISSUER_TICKET_KEY ?? "",
  };
  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => stop.abort());
  withAccountStage(process.env, issuer, async (origin, until) => {
    console.info(JSON.stringify({ origin, until: new Date(until).toISOString() }));
    await delay(Math.max(0, until - Date.now()), undefined, {
      signal: stop.signal,
    }).catch(() => {});
    return { disabled: true };
  }).then((result) => console.info(JSON.stringify(result)), failed);
} else if (
  extra.length ||
  (mode !== "--local" &&
    mode !== "--dry-run" &&
    mode !== "--preflight" &&
    mode !== "--live")
) {
  console.error("Choose --local, --dry-run, --preflight, --live or --account");
  process.exitCode = 2;
} else {
  runStage(mode, process.env).then(
    (result) => console.info(JSON.stringify(result)),
    failed,
  );
}
