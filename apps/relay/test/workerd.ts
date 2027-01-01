import { Miniflare } from "miniflare";

export function localRuntime(
  root: string,
  contents: string,
  bindings: Record<string, string>,
) {
  return new Miniflare({
    resourcePersistencePath: root,
    host: "127.0.0.1",
    unsafeInspectDurableObjects: true,
    logRequests: false,
    telemetry: { enabled: false },
    enableDevRegistry: false,
    workers: [
      {
        config: {
          name: "relay",
          compatibilityDate: "2026-10-23",
          manifest: {
            mainModule: "worker.mjs",
            modules: {
              "worker.mjs": { type: "esm", contents },
            },
          },
          env: {
            ...Object.fromEntries(
              Object.entries(bindings).map(([key, value]) => [
                key,
                { type: "text" as const, value },
              ]),
            ),
            DIRECTORY: {
              type: "durable-object",
              worker: "relay",
              exportName: "Directory",
            },
            ROOM_LIMIT: {
              type: "rate-limit",
              namespace: "1",
              simple: { limit: 120, period: 60 },
            },
            PASS_LIMIT: {
              type: "rate-limit",
              namespace: "2",
              simple: { limit: 10, period: 60 },
            },
            OWNERS: {
              type: "durable-object",
              worker: "relay",
              exportName: "OwnerRooms",
            },
            ROOMS: {
              type: "durable-object",
              worker: "relay",
              exportName: "Room",
            },
          },
          exports: {
            Directory: { type: "durable-object", storage: "sqlite" },
            OwnerRooms: { type: "durable-object", storage: "sqlite" },
            Room: { type: "durable-object", storage: "sqlite" },
          },
        },
      },
    ],
  });
}
