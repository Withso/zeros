export interface CloneSnapshot {
  stage: "connecting" | "receiving" | "unpacking" | "writing";
  percent?: number;
  bytes?: number;
  speed?: number;
  quiet?: number;
}
