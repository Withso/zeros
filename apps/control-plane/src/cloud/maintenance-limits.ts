/** Regular backup forks and wakes share this rolling daily budget. */
export const CLOUD_V2_MAINTENANCE_PER_DAY = 9;
/** Even at day 12, pace wakes so an initial backlog leaves room for people. */
export const MAINTENANCE_WAKES_PER_HOUR = 5;
/** Once the disk deadline has passed, reserve most of Boat's daily starts for live work. */
export const EXPIRED_WAKES_PER_DAY = 40;
