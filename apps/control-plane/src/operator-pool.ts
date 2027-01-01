import { cloudFeatures } from "./config.js";
import { configureCloudPersonal, configureCloudTeamOwnership } from "./db-context.js";

/** An operator command opens its own pool. Give it the rights the server gives its pools (app.ts, server-pools.ts):
 * the same change then has the same effect from either side. No variable takes part. */
export function configureOperatorPool(pool: object): void {
  configureCloudTeamOwnership(pool, cloudFeatures.teamOwnership);
  configureCloudPersonal(pool, cloudFeatures.personalCloud);
}
