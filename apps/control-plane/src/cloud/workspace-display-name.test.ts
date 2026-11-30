import { beforeAll, expect, it } from "vitest";
import { parseWorkspaceDisplayName, WORKSPACE_NAME_LIMIT, WORKSPACE_TITLE_CODE_POINTS_FEATURE } from "./workspace-display-name.js";

let protocol: typeof import("./workspace-display-name.js");
beforeAll(async () => {
  const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../packages/protocol/src/", import.meta.url);
  protocol = await import(new URL("workspace-display-name.ts", root).href);
});

it("mirrors the protocol display-name limit, normalization and validation", () => {
  expect(WORKSPACE_NAME_LIMIT).toBe(protocol.WORKSPACE_NAME_LIMIT);
  expect(WORKSPACE_TITLE_CODE_POINTS_FEATURE).toBe(protocol.WORKSPACE_TITLE_CODE_POINTS_FEATURE);
  for (const name of [
    "", " ", "line\nbreak", "x\u200By", "\u3164\u115F\u1160\uFFA0\u2800", "\u200D\u200C",
    "  Cafe\u0301  ", "கோடு".normalize("NFD"), "కోడ్", "അവന്\u200D", "উদ্\u200Cযাপন",
    "גרסה \u200E12\u200F", "التحديث \u061C12\u200F", "ᠮᠣᠩᠭᠣᠯ\u180Eᠠ", "\u200E\u200F\u061C\u180E",
    "🙂".repeat(200), "🙂".repeat(201), "கோ".repeat(100), "கோ".repeat(100) + "க",
  ]) {
    expect(parseWorkspaceDisplayName(name)).toEqual(protocol.parseWorkspaceDisplayName(name));
  }
});
