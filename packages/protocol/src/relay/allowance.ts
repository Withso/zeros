/** Shared by Relay, the computer and the app. */
export const RELAY_ALLOWANCE = Object.freeze({
  dailyMessages: 1_000_000,
  dailyBytes: 2 ** 32,
  warmHistoryEntries: 6,
  slowTurnMs: 1_000,
  slowUpdatesPerSecond: 10,
  slowTransferBytesPerSecond: 256 * 1024,
});
