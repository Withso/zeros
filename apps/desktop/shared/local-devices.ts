/** One that may open a separate host on this Mac. */
export interface HostDevice {
  key: string;
  name: string;
  fullTerminal: boolean;
  canAllowFullTerminal: boolean;
  /** `always`: on one's own computer, where every workspace is one's own. */
  untrackedFiles: boolean | "always";
}

/** One that may open this Mac's app. */
export interface AppDevice {
  key: string;
  name: string;
  addedAt: number;
  connected: boolean;
}
export type LocalDevice = HostDevice | AppDevice;

export interface DeviceChange {
  key: string;
  consent: "full-terminal" | "untracked-files";
  allowed: boolean;
}
export interface DeviceRemoval {
  key: string;
  remove: true;
}
