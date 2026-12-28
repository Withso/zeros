export type OpenAppKind = "system" | "ide" | "cli";

export interface DetectedOpenApp {
  id: string;
  name: string;
  kind: OpenAppKind;
  iconDataUrl: string | null;
  added?: boolean;
}

// An unfinished lookup may keep a cached app, never introduce a row.
export type OpenAppDetection = DetectedOpenApp | { id: string; uncertain: true };

export interface OpenAppChoice {
  app: DetectedOpenApp;
  unsaved?: boolean;
  evictedId?: string;
}
