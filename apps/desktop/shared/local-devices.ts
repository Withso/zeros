export interface LocalDevice {
  key: string;
  name: string;
  fullTerminal: boolean;
  canAllowFullTerminal: boolean;
  untrackedFiles: boolean;
}

export interface DeviceChange {
  key: string;
  consent: "full-terminal" | "untracked-files";
  allowed: boolean;
}
