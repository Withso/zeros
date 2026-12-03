import { CloudRequestCensus } from "../shared/cloud-request-census";

/** Main's cloud detail and history requests: one main.log line per active minute (counts only). */
export const mainCloudRequestCensus = new CloudRequestCensus(window => console.info(`[cloud-requests] ${CloudRequestCensus.line(window)}`));
