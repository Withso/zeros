interface TranscriptPaintBenchmarkProfileApp {
  commandLine: { hasSwitch(name: string): boolean };
  getPath(name: string): string;
  setPath(name: string, path: string): void;
}

export function bindTranscriptPaintBenchmarkProfile(input: {
  app: TranscriptPaintBenchmarkProfileApp;
  dataRoot: string | undefined;
  rendererProfile: string;
  userDataDir: string;
}): boolean;
