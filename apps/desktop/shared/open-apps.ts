export type OpenAppKind = "system" | "ide" | "cli";

export interface DetectedOpenApp {
  id: string;
  name: string;
  kind: OpenAppKind;
  iconDataUrl: string | null;
  added?: boolean;
}

export interface OpenAppChoice {
  app: DetectedOpenApp;
  unsaved?: boolean;
  evictedId?: string;
}
