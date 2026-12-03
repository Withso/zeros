import { CloudRequestCensus } from "../../../shared/cloud-request-census";

/** The renderer's cloud detail and history requests, once per active minute (counts only). The logger is loaded on
 * first summary: request helpers stay importable outside the app shell (the control plane's client tests). */
export const cloudRequestCensus = new CloudRequestCensus(window => {
  void import("./observability/logging/renderer-log").then(({ logEvent }) => logEvent("cloud_request_window", { ...window }, ["sync", "cloud"]))
    .catch(() => {});
});
